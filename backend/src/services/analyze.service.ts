/**
 * Shared GitHub analysis service.
 * Used by both the /analyze and /compare routes.
 *
 * Perf features:
 *  - In-flight deduplication: concurrent requests for the same username share one promise
 *  - Layered cache: Redis → in-memory Map → GitHub API + Gemini AI
 */

import { db, analysesTable } from "@workspace/db";
import { generateContentWithFallback } from "@workspace/integrations-gemini-ai";
import { calculateScore, type ScoredUser, type ScoredRepo } from "./scoring.service";
import { getCached, setCached, invalidateCache } from "./github-cache.service";
import { logger } from "../lib/logger";
import { AppError } from "../lib/errors";

export interface GithubUser extends ScoredUser {
  message?: string;
}

export type GithubRepo = ScoredRepo;

export interface AiInsights {
  strengths: string[];
  weaknesses: string[];
  suggestions: string[];
  hiringRecommendation: string;
  summary: string;
}

export interface RepoStats {
  totalRepos: number;
  totalStars: number;
  totalForks: number;
  avgStarsPerRepo: number;
  reposWithReadme: number;
  reposWithDescription: number;
  mostStarredRepo: string | null;
  topLanguages: string[];
  forksExcluded?: number;
}

export interface AnalysisData {
  id?: number;
  username: string;
  profile: GithubUser;
  repoStats: RepoStats;
  languageDistribution: Record<string, number>;
  scoreBreakdown: {
    repoQuality: number;
    activityConsistency: number;
    techDiversity: number;
    popularity: number;
    completeness: number;
    total: number;
  };
  aiInsights: AiInsights;
  analyzedAt: string;
  cached: boolean;
  cacheSource: string | null;
}

// ── In-flight deduplication ──────────────────────────────────────────────────
// Prevents duplicate GitHub API + Gemini calls when multiple users request the
// same username simultaneously before the first result is cached.
const inFlight = new Map<string, Promise<AnalysisData>>();

// ── GitHub fetch helpers ─────────────────────────────────────────────────────

export async function fetchGitHubUser(username: string, token?: string): Promise<GithubUser> {
  let res: Response;
  try {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "DevScope-AI-Scorer/1.0",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Pragma: "no-cache",
    };
    const authToken = token || process.env.GITHUB_TOKEN;
    if (authToken) {
      headers.Authorization = `token ${authToken}`;
    }

    res = await fetch(`https://api.github.com/users/${username}`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    logger.warn({ err, username }, "GitHub API network error");
    throw new AppError(502, "github_api_error", "Could not reach GitHub API. Please try again.");
  }

  if (res.status === 404) {
    throw new AppError(404, "github_not_found", `GitHub user '${username}' not found`);
  }
  if (res.status === 429 || res.status === 403) {
    throw new AppError(429, "github_rate_limit", "GitHub API rate limit exceeded. Please try again in a few minutes.");
  }
  if (!res.ok) {
    throw new AppError(502, "github_api_error", `GitHub API returned an error (HTTP ${res.status}). Try again shortly.`);
  }
  return res.json() as Promise<GithubUser>;
}

export async function fetchGitHubRepos(username: string, token?: string): Promise<GithubRepo[]> {
  try {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "DevScope-AI-Scorer/1.0",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Pragma: "no-cache",
    };
    const authToken = token || process.env.GITHUB_TOKEN;
    if (authToken) {
      headers.Authorization = `token ${authToken}`;
    }

    const res = await fetch(
      `https://api.github.com/users/${username}/repos?per_page=100&sort=updated&type=owner`,
      {
        headers,
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return [];
    const repos = (await res.json()) as GithubRepo[];
    return repos.filter((r) => !r.fork);
  } catch {
    logger.warn({ username }, "Failed to fetch GitHub repos — continuing with empty list");
    return [];
  }
}

export async function enrichTopReposWithReadmeCheck(
  username: string,
  repos: GithubRepo[],
): Promise<void> {
  const candidates = [...repos]
    .filter((r) => !r.fork && !r.archived && (r.size ?? 100) > 0)
    .sort((a, b) => b.stargazers_count - a.stargazers_count || (b.pushed_at ?? b.updated_at).localeCompare(a.pushed_at ?? a.updated_at))
    .slice(0, 5);

  await Promise.all(
    candidates.map(async (repo) => {
      const branch = repo.default_branch || "main";
      for (const file of ["README.md", "readme.md"]) {
        try {
          const res = await fetch(
            `https://raw.githubusercontent.com/${encodeURIComponent(username)}/${encodeURIComponent(repo.name)}/${encodeURIComponent(branch)}/${file}`,
            { signal: AbortSignal.timeout(3_000) },
          );
          if (res.ok) {
            const text = await res.text();
            repo.hasRealReadme = text.trim().length > 0;
            repo.readmeBytes = Buffer.byteLength(text, "utf8");
            return;
          }
          if (res.status !== 404) break;
        } catch {
          // Network/timeout — leave unchecked rather than faking
          return;
        }
      }
      repo.hasRealReadme = false;
      repo.readmeBytes = 0;
    }),
  );
}

export function computeLanguageDistribution(repos: GithubRepo[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const repo of repos) {
    if (repo.language) counts[repo.language] = (counts[repo.language] ?? 0) + 1;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total === 0) return {};
  return Object.fromEntries(
    Object.entries(counts).map(([k, v]) => [k, Math.round((v / total) * 1000) / 10]),
  );
}

export async function generateAiInsights(
  user: GithubUser,
  repoStats: RepoStats,
  scoreResult: ReturnType<typeof calculateScore>,
  languageDist: Record<string, number>,
): Promise<AiInsights> {
  const { flat: scoreBreakdown, breakdown, meta } = scoreResult;

  const prompt = `You are a senior technical recruiter analyzing a GitHub profile. Provide a structured assessment.

GitHub Profile:
- Username: ${user.login}
- Name: ${user.name ?? "Not set"}
- Bio: ${user.bio ?? "Not set"}
- Account age: since ${user.created_at.split("T")[0]} (${meta.accountAgeYears} years)
- Public repos: ${user.public_repos} (${meta.ownedRepos} owned non-fork, ${meta.substantiveRepos} substantive >20KB)
- Followers: ${user.followers}
- Total stars: ${meta.totalStars}
- Total forks: ${meta.totalForks}
- Most starred repo: ${repoStats.mostStarredRepo ?? "None"}
- Languages: ${Object.keys(languageDist).join(", ") || "None"}
- Days since last code push: ${meta.daysSinceLastCommit}
- Active repo ratio (12mo): ${meta.activeRepoRatio}%
- Real README.md coverage (top ${meta.readmeCheckedCount} repos checked): ${meta.readmeCoverage}%
- Repo description coverage: ${meta.descriptionCoverage}%

Deterministic Score: ${scoreBreakdown.total}/100
- Repo Quality: ${scoreBreakdown.repoQuality}/30 — ${breakdown.repoQuality.reason}
- Activity: ${scoreBreakdown.activityConsistency}/25 — ${breakdown.activity.reason}
- Tech Diversity: ${scoreBreakdown.techDiversity}/20 — ${breakdown.diversity.reason}
- Popularity: ${scoreBreakdown.popularity}/15 — ${breakdown.popularity.reason}
- Completeness: ${scoreBreakdown.completeness}/10 — ${breakdown.completeness.reason}

Return ONLY a JSON object:
{
  "strengths": ["strength 1", "strength 2", "strength 3"],
  "weaknesses": ["weakness 1", "weakness 2"],
  "suggestions": ["suggestion 1", "suggestion 2", "suggestion 3"],
  "hiringRecommendation": "strong_hire" | "hire" | "consider" | "pass",
  "summary": "2-3 sentence executive summary referencing specific data points"
}`;

  try {
    const { response, modelUsed } = await generateContentWithFallback({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: { maxOutputTokens: 8192, responseMimeType: "application/json", temperature: 0.7 },
    });
    const parsed = JSON.parse(response.text ?? "{}");
    logger.info({ username: user.login, modelUsed }, "Gemini AI insights generated successfully");
    return {
      strengths: parsed.strengths ?? [],
      weaknesses: parsed.weaknesses ?? [],
      suggestions: parsed.suggestions ?? [],
      hiringRecommendation: parsed.hiringRecommendation ?? "consider",
      summary: parsed.summary ?? "No summary available.",
    };
  } catch (err: any) {
    logger.warn({ err: err?.message || err, username: user.login }, "Gemini AI insights failed — using deterministic fallback");
    const score = scoreBreakdown.total;
    return {
      strengths: [
        meta.activeRepoRatio > 60
          ? `Actively maintains ${meta.activeRepoRatio}% of repos in the last year`
          : "Has established GitHub presence",
        repoStats.topLanguages.length > 2
          ? `Proficient in multiple technologies: ${repoStats.topLanguages.slice(0, 3).join(", ")}`
          : "Focused technical skillset",
        meta.totalStars > 10
          ? `${meta.totalStars} community stars show recognised work`
          : "Building a public portfolio",
      ],
      weaknesses: [
        scoreBreakdown.completeness < 6
          ? "Profile completeness needs improvement (bio, descriptions)"
          : "Could improve repo documentation coverage",
        meta.daysSinceLastCommit > 90
          ? `No GitHub activity in ${meta.daysSinceLastCommit} days`
          : "Limited community engagement (forks/stars)",
      ],
      suggestions: [
        "Add detailed README files to key repositories",
        "Contribute to popular open-source projects to build recognition",
        "Showcase projects with live demos and documentation",
      ],
      hiringRecommendation: score >= 70 ? "hire" : score >= 50 ? "consider" : "pass",
      summary: `Developer scored ${score}/100. Has ${meta.ownedRepos} owned repos across ${meta.distinctLanguages} language(s), last active ${meta.daysSinceLastCommit} days ago. ${breakdown.repoQuality.reason}.`,
    };
  }
}

// ── Core analysis function ───────────────────────────────────────────────────

export interface AnalyzeUserOptions {
  forceRefresh?: boolean;
  token?: string;
}

async function _runAnalysis(username: string, token?: string): Promise<AnalysisData> {
  const [user, repos] = await Promise.all([
    fetchGitHubUser(username, token),
    fetchGitHubRepos(username, token),
  ]);

  await enrichTopReposWithReadmeCheck(user.login, repos);
  const languageDistribution = computeLanguageDistribution(repos);
  const scoreResult = calculateScore(user, repos, languageDistribution);
  const { flat: scoreBreakdown, meta } = scoreResult;

  const repoStats: RepoStats = {
    totalRepos: repos.length,
    totalStars: meta.totalStars,
    totalForks: meta.totalForks,
    avgStarsPerRepo: meta.avgStarsPerRepo,
    reposWithReadme: Math.round((repos.length * meta.readmeCoverage) / 100),
    reposWithDescription: Math.round((repos.length * meta.descriptionCoverage) / 100),
    mostStarredRepo:
      [...repos].sort((a, b) => b.stargazers_count - a.stargazers_count)[0]?.name ?? null,
    topLanguages: Object.entries(languageDistribution)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([lang]) => lang),
    forksExcluded: Math.max(0, (user.public_repos ?? 0) - repos.length),
  };

  const aiInsights = await generateAiInsights(user, repoStats, scoreResult, languageDistribution);

  const [saved] = await db
    .insert(analysesTable)
    .values({
      username: user.login.toLowerCase(),
      score: String(scoreBreakdown.total),
      hiringRecommendation: aiInsights.hiringRecommendation,
      avatarUrl: user.avatar_url,
      topLanguages: repoStats.topLanguages,
      profileJson: user as unknown as Record<string, unknown>,
      repoStatsJson: repoStats as unknown as Record<string, unknown>,
      languageDistributionJson: languageDistribution,
      scoreBreakdownJson: scoreBreakdown as unknown as Record<string, unknown>,
      aiInsightsJson: aiInsights as unknown as Record<string, unknown>,
    })
    .returning();

  logger.info({ username }, "Analysis complete — saving to DB");

  const result: AnalysisData = {
    id: saved.id,
    username: user.login,
    profile: user,
    repoStats,
    languageDistribution,
    scoreBreakdown,
    aiInsights,
    analyzedAt: saved.analyzedAt instanceof Date 
      ? saved.analyzedAt.toISOString() 
      : new Date(saved.analyzedAt).toISOString(),
    cached: false,
    cacheSource: null,
  };

  await setCached(username, result);

  return result;
}

export async function analyzeUser(
  username: string,
  options: AnalyzeUserOptions = {}
): Promise<AnalysisData> {
  const { forceRefresh = false, token } = options;

  // 1 — If forceRefresh requested, bust the cache
  if (forceRefresh) {
    logger.info({ username }, "[FORCE REFRESH] Invalidation requested — fetching real-time data from GitHub API");
    await invalidateCache(username);
    inFlight.delete(username);
  } else {
    // Cache hit check (Redis → memory)
    const hit = await getCached(username);
    if (hit) {
      return { ...(hit.data as AnalysisData), cached: true, cacheSource: hit.source };
    }
  }

  // 2 — In-flight deduplication: if another request is already running for this
  //     username, join it instead of spawning a duplicate GitHub + AI call.
  const existing = inFlight.get(username);
  if (existing && !forceRefresh) {
    logger.info({ username }, "[IN-FLIGHT] Joining existing request — deduplicating concurrent call");
    const result = await existing;
    return { ...result, cached: true, cacheSource: "in-flight" };
  }

  // 3 — New request: register it so concurrent callers can join
  const promise = _runAnalysis(username, token).finally(() => {
    inFlight.delete(username);
  });

  inFlight.set(username, promise);
  return promise;
}
