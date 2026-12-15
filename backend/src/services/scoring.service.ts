/**
 * Deterministic GitHub Scoring Engine for DevScope AI
 * Every point is earned from real, verifiable GitHub signals.
 * No fake proxies, no arbitrary HTML > C bias, no penalty for experimenting.
 */

export interface ScoredRepo {
  name: string;
  description: string | null;
  language: string | null;
  stargazers_count: number;
  forks_count: number;
  updated_at: string;
  pushed_at?: string;
  size?: number;
  homepage?: string | null;
  license?: { spdx_id?: string | null } | null;
  topics?: string[];
  archived?: boolean;
  default_branch?: string;
  fork: boolean;
  /** Set by analyze.service after checking raw.githubusercontent.com */
  hasRealReadme?: boolean;
  readmeBytes?: number;
}

export interface ScoredUser {
  login: string;
  name: string | null;
  avatar_url: string;
  bio: string | null;
  location: string | null;
  blog?: string | null;
  email?: string | null;
  public_repos: number;
  followers: number;
  following: number;
  created_at: string;
  html_url: string;
}

export interface CategoryScore {
  score: number;
  max: number;
  reason: string;
  sub: Record<string, { value: number; max: number; note: string }>;
}

export interface ScoreResult {
  total: number;
  breakdown: {
    repoQuality: CategoryScore;
    activity: CategoryScore;
    diversity: CategoryScore;
    popularity: CategoryScore;
    completeness: CategoryScore;
  };
  /** Flat format kept for API/frontend backward compatibility */
  flat: {
    repoQuality: number;
    activityConsistency: number;
    techDiversity: number;
    popularity: number;
    completeness: number;
    total: number;
  };
  meta: {
    ownedRepos: number;
    substantiveRepos: number;
    totalStars: number;
    totalForks: number;
    avgStarsPerRepo: number;
    readmeCoverage: number;
    readmeCheckedCount: number;
    descriptionCoverage: number;
    distinctLanguages: number;
    daysSinceLastCommit: number;
    activeRepoRatio: number;
    accountAgeYears: number;
  };
}

// ─── Fair language weights (no systems-language blind spots) ───────────────
const LANG_TIERS: Record<string, number> = {
  // Systems & high-demand modern
  TypeScript: 2.0, Rust: 2.0, Go: 2.0, C: 1.8, "C++": 1.8,
  Kotlin: 1.8, Swift: 1.8, Python: 1.8, Java: 1.6, "C#": 1.6,
  JavaScript: 1.5, Dart: 1.5, Elixir: 1.5, Scala: 1.5, "F#": 1.5,
  Haskell: 1.4, Ruby: 1.3, PHP: 1.2, Lua: 1.1, R: 1.1,
  Shell: 0.9, Dockerfile: 0.8, HTML: 0.5, CSS: 0.5,
};

function logNorm(value: number, scale: number): number {
  return Math.log10(value + 1) / Math.log10(scale + 1);
}

function clamp(v: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function getPushTimestamp(repo: ScoredRepo): number {
  return new Date(repo.pushed_at ?? repo.updated_at).getTime();
}

// ─── 1. Repo Quality (max 30) ─────────────────────────────────────────────
function scoreRepoQuality(repos: ScoredRepo[]): CategoryScore {
  const MAX = 30;
  const activeRepos = repos.filter((r) => !r.archived);
  const pool = activeRepos.length > 0 ? activeRepos : repos;

  if (pool.length === 0) {
    return {
      score: 0,
      max: MAX,
      reason: "No owned repositories found",
      sub: {
        readmeQuality: { value: 0, max: 10, note: "No repos" },
        topRepoImpact: { value: 0, max: 10, note: "No repos" },
        polishAndDocs: { value: 0, max: 10, note: "No repos" },
      },
    };
  }

  // 1a. Real README check (0-10): only credit repos where README.md was actually verified
  const checked = pool.filter((r) => r.hasRealReadme !== undefined);
  let readmeScore = 0;
  let readmeNote = "README files not checked";
  if (checked.length > 0) {
    const points = checked.reduce((sum, r) => {
      if (!r.hasRealReadme) return sum;
      return sum + ((r.readmeBytes ?? 0) >= 250 ? 1 : 0.5);
    }, 0);
    const ratio = points / checked.length;
    readmeScore = round1(ratio * 10);
    const fullCount = checked.filter((r) => r.hasRealReadme && (r.readmeBytes ?? 0) >= 250).length;
    readmeNote = `${fullCount}/${checked.length} top repos have a substantive README.md`;
  }

  // 1b. Top-repo impact + code substance (0-10): does NOT punish experimenting
  const top3Stars = [...pool]
    .sort((a, b) => b.stargazers_count - a.stargazers_count)
    .slice(0, 3)
    .reduce((sum, r) => sum + r.stargazers_count, 0);
  const topStarScore = clamp(logNorm(top3Stars, 300)) * 7;

  // Repos with real code (> 20 KB) or unknown size (backward compat)
  const substantiveCount = pool.filter((r) => (r.size ?? 100) > 20).length;
  const substanceRatio = substantiveCount / pool.length;
  const substanceScore = substanceRatio * 3;
  const impactScore = round1(topStarScore + substanceScore);

  // 1c. Descriptions + production polish (license, live homepage, topics) (0-10)
  const descRepos = pool.filter((r) => r.description && r.description.trim().length > 0).length;
  const descRatio = descRepos / pool.length;
  const descScore = descRatio * 5;

  const licensedRatio = pool.filter((r) => r.license?.spdx_id && r.license.spdx_id !== "NOASSERTION").length / pool.length;
  const polishedRatio =
    pool.filter((r) => (r.homepage && r.homepage.trim().length > 0) || (r.topics && r.topics.length > 0)).length /
    pool.length;
  const polishScore = round1(descScore + licensedRatio * 2.5 + polishedRatio * 2.5);

  const total = Math.min(MAX, Math.round(readmeScore + impactScore + polishScore));

  const reason =
    checked.length > 0 && readmeScore < 3
      ? "Top repositories are missing detailed README.md files"
      : descRatio < 0.4
        ? "Many repositories lack descriptions or project metadata"
        : top3Stars < 5
          ? "Solid repository structure and docs with early community traction"
          : "Well-documented repositories with strong flagship impact";

  return {
    score: total,
    max: MAX,
    reason,
    sub: {
      readmeQuality: { value: readmeScore, max: 10, note: readmeNote },
      topRepoImpact: {
        value: impactScore,
        max: 10,
        note: `${top3Stars} stars across top 3 repos; ${substantiveCount}/${pool.length} substantive repos`,
      },
      polishAndDocs: {
        value: polishScore,
        max: 10,
        note: `${Math.round(descRatio * 100)}% described, ${Math.round(licensedRatio * 100)}% licensed, ${Math.round(polishedRatio * 100)}% with topics/demos`,
      },
    },
  };
}

// ─── 2. Activity Consistency (max 25) ────────────────────────────────────
function scoreActivity(user: ScoredUser, repos: ScoredRepo[]): CategoryScore {
  const MAX = 25;
  const now = Date.now();
  const activePool = repos.filter((r) => !r.archived);
  const pool = activePool.length > 0 ? activePool : repos;

  // Days since most recent code push (pushed_at, not updated_at)
  const sortedByPush = [...pool].sort((a, b) => getPushTimestamp(b) - getPushTimestamp(a));
  const lastPushed = sortedByPush[0] ? getPushTimestamp(sortedByPush[0]) : 0;
  const daysSinceLast = lastPushed ? Math.max(0, Math.floor((now - lastPushed) / 86_400_000)) : 9999;

  const recencyScore =
    daysSinceLast <= 7   ? 12 :
    daysSinceLast <= 30  ? 11 :
    daysSinceLast <= 60  ? 9  :
    daysSinceLast <= 90  ? 7  :
    daysSinceLast <= 180 ? 5  :
    daysSinceLast <= 365 ? 3  :
                           0;

  // Active non-archived repo ratio in last 12 months (0-8)
  const oneYear = 365 * 86_400_000;
  const activeLastYear = pool.filter((r) => now - getPushTimestamp(r) < oneYear).length;
  const activeRatio = pool.length > 0 ? activeLastYear / pool.length : 0;
  const activeScore = round1(clamp(activeRatio) * 8);

  // Account maturity (0-5): cap at 4 years
  const accountAgeYears = Math.max(0, (now - new Date(user.created_at).getTime()) / (365 * 86_400_000));
  const maturityScore = round1(clamp(accountAgeYears / 4) * 5);

  const total = Math.min(MAX, Math.round(recencyScore + activeScore + maturityScore));

  const reason =
    daysSinceLast <= 30  ? "Very recently active — code pushed in the past month" :
    daysSinceLast <= 90  ? "Moderately active — last code push within 3 months" :
    daysSinceLast <= 180 ? "Somewhat active — last code push within 6 months" :
    daysSinceLast <= 365 ? "Low activity — last code push over 6 months ago" :
                           "Inactive — no code pushes in over a year";

  return {
    score: total,
    max: MAX,
    reason,
    sub: {
      recency:     { value: recencyScore,  max: 12, note: `${daysSinceLast} days since last code push` },
      activeRatio: { value: activeScore,   max: 8,  note: `${activeLastYear}/${pool.length} non-archived repos pushed in last 12 months` },
      maturity:    { value: maturityScore, max: 5,  note: `${round1(accountAgeYears)} years on GitHub (max 4yr)` },
    },
  };
}

// ─── 3. Tech Diversity & Depth (max 20) ──────────────────────────────────
function scoreDiversity(repos: ScoredRepo[], languageDist: Record<string, number>): CategoryScore {
  const MAX = 20;
  const langs = Object.keys(languageDist);
  const distinctCount = langs.length;

  // Breadth (0-8): log-normalized against 6 languages so specialists aren't penalized
  const breadthScore = round1(clamp(logNorm(distinctCount, 6)) * 8);

  // Depth (0-6): languages used across 2+ substantive repos
  const langRepoCounts: Record<string, number> = {};
  for (const r of repos) {
    if (r.language && (r.size ?? 100) > 0) {
      langRepoCounts[r.language] = (langRepoCounts[r.language] ?? 0) + 1;
    }
  }
  const deepLangs = Object.values(langRepoCounts).filter((c) => c >= 2).length;
  const depthScore = round1(clamp(deepLangs / 3) * 6);

  // Industry relevance (0-6)
  let tierTotal = 0;
  const tierHits: string[] = [];
  for (const lang of langs) {
    const weight = LANG_TIERS[lang] ?? 0.8;
    if (LANG_TIERS[lang] !== undefined) tierHits.push(lang);
    tierTotal += weight;
  }
  const relevanceScore = round1(clamp(tierTotal / 6) * 6);

  const total = Math.min(MAX, Math.round(breadthScore + depthScore + relevanceScore));

  const reason =
    distinctCount === 0 ? "No language data available" :
    deepLangs === 0 && distinctCount <= 2 ? `Early stack — ${distinctCount} language(s) across single repos` :
    distinctCount <= 2  ? `Focused specialist — deep usage in ${langs.join(" & ")}` :
    distinctCount <= 5  ? `Balanced stack — ${distinctCount} languages (${deepLangs} with multi-repo depth)` :
                          `Strong polyglot profile — ${distinctCount} languages`;

  return {
    score: total,
    max: MAX,
    reason,
    sub: {
      langBreadth:   { value: breadthScore,   max: 8, note: `${distinctCount} distinct language(s) (baseline 6)` },
      langDepth:     { value: depthScore,     max: 6, note: `${deepLangs} language(s) used in 2+ repos` },
      langRelevance: { value: relevanceScore, max: 6, note: tierHits.length > 0 ? `Core stack: ${tierHits.slice(0, 5).join(", ")}` : "No primary languages detected" },
    },
  };
}

// ─── 4. Popularity (max 15) ───────────────────────────────────────────────
function scorePopularity(user: ScoredUser, repos: ScoredRepo[]): CategoryScore {
  const MAX = 15;
  const totalStars = repos.reduce((s, r) => s + r.stargazers_count, 0);
  const totalForks = repos.reduce((s, r) => s + r.forks_count, 0);

  const starScore = round1(clamp(logNorm(totalStars, 500)) * 8);
  const forkScore = round1(clamp(logNorm(totalForks, 200)) * 4);
  const followerScore = round1(clamp(logNorm(user.followers, 500)) * 3);

  const total = Math.min(MAX, Math.round(starScore + forkScore + followerScore));

  const reason =
    totalStars === 0 && user.followers < 5 ? "No community traction yet — no stars or followers" :
    totalStars < 10 && user.followers < 20 ? "Early community presence — limited stars and followers" :
    totalStars < 50                         ? `Growing recognition — ${totalStars} stars, ${user.followers} followers` :
    totalStars < 500                        ? `Solid community presence — ${totalStars} stars across repos` :
                                              `Strong community traction — ${totalStars} stars, ${user.followers} followers`;

  return {
    score: total,
    max: MAX,
    reason,
    sub: {
      totalStars: { value: starScore,     max: 8, note: `${totalStars} total stars (log-norm vs 500)` },
      totalForks: { value: forkScore,     max: 4, note: `${totalForks} total forks (log-norm vs 200)` },
      followers:  { value: followerScore, max: 3, note: `${user.followers} followers (log-norm vs 500)` },
    },
  };
}

// ─── 5. Completeness (max 10) ─────────────────────────────────────────────
function scoreCompleteness(user: ScoredUser, repos: ScoredRepo[]): CategoryScore {
  const MAX = 10;
  let total = 0;
  const missing: string[] = [];
  const present: string[] = [];

  let bioScore = 0;
  if (user.bio && user.bio.trim().length >= 20) { bioScore = 3; present.push("bio"); }
  else if (user.bio && user.bio.trim().length > 0) { bioScore = 1; }
  else { missing.push("bio"); }
  total += bioScore;

  const hasCustomAvatar = !user.avatar_url.includes("identicon") && !user.avatar_url.includes("gravatar");
  const avatarScore = hasCustomAvatar ? 2 : 0;
  total += avatarScore;
  if (!hasCustomAvatar) missing.push("profile photo");
  else present.push("profile photo");

  const locScore = user.location ? 1 : 0;
  total += locScore;
  if (!user.location) missing.push("location");
  else present.push("location");

  const blogScore = user.blog && user.blog.trim().length > 0 ? 1 : 0;
  total += blogScore;
  if (!blogScore) missing.push("website");
  else present.push("website");

  const descRatio = repos.length > 0
    ? repos.filter((r) => r.description && r.description.trim().length > 0).length / repos.length
    : 0;
  const repoDescScore = descRatio >= 0.6 ? 3 : descRatio >= 0.3 ? 2 : descRatio > 0 ? 1 : 0;
  total += repoDescScore;
  if (repoDescScore < 3) missing.push(`repo descriptions (${Math.round(descRatio * 100)}% covered)`);
  else present.push("repo descriptions");

  total = Math.min(MAX, total);

  const reason =
    missing.length === 0 ? "Fully complete professional profile" :
    missing.length <= 2  ? `Nearly complete — missing: ${missing.join(", ")}` :
    present.length <= 1  ? `Sparse profile — add: ${missing.slice(0, 3).join(", ")}` :
                           `Partially complete — missing: ${missing.slice(0, 3).join(", ")}`;

  return {
    score: total,
    max: MAX,
    reason,
    sub: {
      bio:           { value: bioScore,      max: 3, note: user.bio ? `Bio: "${user.bio.slice(0, 50)}..."` : "No bio set" },
      avatar:        { value: avatarScore,   max: 2, note: hasCustomAvatar ? "Custom avatar detected" : "Default/Gravatar avatar" },
      location:      { value: locScore,      max: 1, note: user.location ?? "Not set" },
      website:       { value: blogScore,     max: 1, note: (user.blog && user.blog.trim()) ? user.blog : "Not set" },
      repoDescRatio: { value: repoDescScore, max: 3, note: `${Math.round(descRatio * 100)}% of repos have descriptions` },
    },
  };
}

// ─── Main exported function ───────────────────────────────────────────────
export function calculateScore(
  user: ScoredUser,
  repos: ScoredRepo[],
  languageDistribution: Record<string, number>,
): ScoreResult {
  const ownedRepos = repos.filter((r) => !r.fork);
  const nonArchived = ownedRepos.filter((r) => !r.archived);
  const activePool = nonArchived.length > 0 ? nonArchived : ownedRepos;

  const repoQuality  = scoreRepoQuality(ownedRepos);
  const activity     = scoreActivity(user, ownedRepos);
  const diversity    = scoreDiversity(ownedRepos, languageDistribution);
  const popularity   = scorePopularity(user, ownedRepos);
  const completeness = scoreCompleteness(user, ownedRepos);

  const total =
    repoQuality.score +
    activity.score +
    diversity.score +
    popularity.score +
    completeness.score;

  const totalStars = ownedRepos.reduce((s, r) => s + r.stargazers_count, 0);
  const totalForks = ownedRepos.reduce((s, r) => s + r.forks_count, 0);
  const now = Date.now();
  const sortedByPush = [...activePool].sort((a, b) => getPushTimestamp(b) - getPushTimestamp(a));
  const lastPushed = sortedByPush[0] ? getPushTimestamp(sortedByPush[0]) : 0;
  const daysSinceLast = lastPushed ? Math.max(0, Math.floor((now - lastPushed) / 86_400_000)) : 9999;
  const oneYear = 365 * 86_400_000;
  const activeLastYear = activePool.filter((r) => now - getPushTimestamp(r) < oneYear).length;

  const checkedReadmes = activePool.filter((r) => r.hasRealReadme !== undefined);
  const realReadmeCount = checkedReadmes.filter((r) => r.hasRealReadme && (r.readmeBytes ?? 0) >= 250).length;

  return {
    total,
    breakdown: { repoQuality, activity, diversity, popularity, completeness },
    flat: {
      repoQuality:         repoQuality.score,
      activityConsistency: activity.score,
      techDiversity:       diversity.score,
      popularity:          popularity.score,
      completeness:        completeness.score,
      total,
    },
    meta: {
      ownedRepos:          ownedRepos.length,
      substantiveRepos:    ownedRepos.filter((r) => (r.size ?? 100) > 20).length,
      totalStars,
      totalForks,
      avgStarsPerRepo:     ownedRepos.length > 0 ? Math.round((totalStars / ownedRepos.length) * 10) / 10 : 0,
      readmeCoverage:      checkedReadmes.length > 0 ? Math.round((realReadmeCount / checkedReadmes.length) * 100) : 0,
      readmeCheckedCount:  checkedReadmes.length,
      descriptionCoverage: ownedRepos.length > 0
                             ? Math.round((ownedRepos.filter((r) => r.description && r.description.trim().length > 0).length / ownedRepos.length) * 100)
                             : 0,
      distinctLanguages:   Object.keys(languageDistribution).length,
      daysSinceLastCommit: daysSinceLast,
      activeRepoRatio:     activePool.length > 0 ? Math.round((activeLastYear / activePool.length) * 100) : 0,
      accountAgeYears:     Math.max(0, Math.round(((now - new Date(user.created_at).getTime()) / (365 * 86_400_000)) * 10) / 10),
    },
  };
}
