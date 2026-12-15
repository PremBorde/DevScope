import { Router, Request, Response, NextFunction } from "express";
import { calculateScore } from "../services/scoring.service";
import { getCached, setCached, CACHE_TTL_SECONDS } from "../services/github-cache.service";
import {
  fetchGitHubUser,
  fetchGitHubRepos,
  computeLanguageDistribution,
} from "../services/analyze.service";
import { validateUsername } from "../middleware/validate-username";

const router = Router();

// Cache key namespace for debug route (separate from full-analysis cache)
const DEBUG_NAMESPACE = "__debug__";

router.get("/:username", validateUsername(), async (req: Request, res: Response, next: NextFunction) => {
  const username = req.params.username as string;

  const forceRefresh = req.query.fresh === "true" || req.query.force === "true";

  // ── Cache lookup for debug scores ──────────────────────────────────────
  const debugUsername = `${DEBUG_NAMESPACE}${username}`;
  if (!forceRefresh) {
    const hit = await getCached(debugUsername);
    if (hit) {
      res.json({ ...(hit.data as object), cached: true, cacheSource: hit.source });
      return;
    }
  }

  try {
    const [user, allRepos] = await Promise.all([
      fetchGitHubUser(username),
      fetchGitHubRepos(username),
    ]);

    const languageDistribution = computeLanguageDistribution(allRepos);
    const result = calculateScore(user, allRepos, languageDistribution);

    const grade =
      result.total >= 80 ? "A" :
      result.total >= 70 ? "B" :
      result.total >= 55 ? "C" :
      result.total >= 40 ? "D" : "F";

    const response = {
      username: user.login,
      name: user.name,
      score: result.total,
      grade,
      breakdown: {
        repoQuality:  { score: result.breakdown.repoQuality.score,  max: result.breakdown.repoQuality.max,  reason: result.breakdown.repoQuality.reason,  sub: result.breakdown.repoQuality.sub },
        activity:     { score: result.breakdown.activity.score,     max: result.breakdown.activity.max,     reason: result.breakdown.activity.reason,     sub: result.breakdown.activity.sub },
        diversity:    { score: result.breakdown.diversity.score,    max: result.breakdown.diversity.max,    reason: result.breakdown.diversity.reason,    sub: result.breakdown.diversity.sub },
        popularity:   { score: result.breakdown.popularity.score,   max: result.breakdown.popularity.max,   reason: result.breakdown.popularity.reason,   sub: result.breakdown.popularity.sub },
        completeness: { score: result.breakdown.completeness.score, max: result.breakdown.completeness.max, reason: result.breakdown.completeness.reason, sub: result.breakdown.completeness.sub },
      },
      meta: result.meta,
      scoringVersion: "2.0.0-deterministic",
      cacheTtlSeconds: CACHE_TTL_SECONDS,
      explanation: {
        repoQuality:  "README/description coverage (12) + avg stars log-norm (10) + any-description ratio (8)",
        activity:     "Days-since-last-commit tier (12) + active-repo ratio last 12mo (8) + account maturity (5)",
        diversity:    "Language breadth log-norm (10) + industry-language tier weights (10)",
        popularity:   "Total stars log-norm vs 500 (8) + forks log-norm vs 200 (4) + followers log-norm vs 500 (3)",
        completeness: "Meaningful bio (3) + custom avatar (2) + location (1) + website (1) + repo desc ratio (2)",
      },
      cached: false,
      cacheSource: null,
    };

    // Cache the debug result too
    await setCached(debugUsername, response);

    res.json(response);
  } catch (err: unknown) {
    next(err);
  }
});

export default router;
