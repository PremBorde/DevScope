import { Request, Response, NextFunction } from "express";
import {
  GetAnalysisHistoryQueryParams,
  GetUserAnalysisHistoryParams,
} from "@workspace/api-zod";
import { db, analysesTable } from "@workspace/db";
import { desc, sql } from "drizzle-orm";
import { redisGet, redisSet } from "../config/redis";

const PLATFORM_STATS_CACHE_KEY = "stats:platform";
const PLATFORM_STATS_TTL_SECONDS = 300; // 5 minutes
let memoryStatsCache: { data: unknown; expiresAt: number } | null = null;

/**
 * Controller for platform analysis history and statistics.
 */
export class HistoryController {
  /**
   * GET /api/history
   */
  static async getGlobalHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
    const parseResult = GetAnalysisHistoryQueryParams.safeParse(req.query);
    const limit = parseResult.success ? (parseResult.data.limit ?? 10) : 10;

    try {
      const rows = await db
        .select({
          id: analysesTable.id,
          username: analysesTable.username,
          score: analysesTable.score,
          hiringRecommendation: analysesTable.hiringRecommendation,
          avatarUrl: analysesTable.avatarUrl,
          topLanguages: analysesTable.topLanguages,
          analyzedAt: analysesTable.analyzedAt,
        })
        .from(analysesTable)
        .orderBy(desc(analysesTable.analyzedAt))
        .limit(limit);

      res.json(
        rows.map((r) => ({
          id: r.id,
          username: r.username,
          score: Number(r.score) || 0,
          hiringRecommendation: r.hiringRecommendation,
          avatarUrl: r.avatarUrl,
          topLanguages: r.topLanguages,
          analyzedAt: r.analyzedAt instanceof Date ? r.analyzedAt.toISOString() : new Date(r.analyzedAt).toISOString(),
        })),
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/history/:username
   */
  static async getUserHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
    const parseResult = GetUserAnalysisHistoryParams.safeParse(req.params);
    if (!parseResult.success) {
      res.status(400).json({ error: "validation_error", message: "Invalid username" });
      return;
    }

    const { username } = parseResult.data;

    try {
      const rows = await db
        .select({
          id: analysesTable.id,
          username: analysesTable.username,
          score: analysesTable.score,
          hiringRecommendation: analysesTable.hiringRecommendation,
          avatarUrl: analysesTable.avatarUrl,
          topLanguages: analysesTable.topLanguages,
          analyzedAt: analysesTable.analyzedAt,
        })
        .from(analysesTable)
        .where(sql`lower(${analysesTable.username}) = ${username.toLowerCase()}`)
        .orderBy(desc(analysesTable.analyzedAt));

      res.json(
        rows.map((r) => ({
          id: r.id,
          username: r.username,
          score: Number(r.score) || 0,
          hiringRecommendation: r.hiringRecommendation,
          avatarUrl: r.avatarUrl,
          topLanguages: r.topLanguages,
          analyzedAt: r.analyzedAt instanceof Date ? r.analyzedAt.toISOString() : new Date(r.analyzedAt).toISOString(),
        })),
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/history/stats/platform
   */
  static async getPlatformStats(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const cached = await redisGet(PLATFORM_STATS_CACHE_KEY);
      if (cached) {
        try {
          res.json(JSON.parse(cached));
          return;
        } catch {
          // corrupt cache — recompute
        }
      }
      if (memoryStatsCache && memoryStatsCache.expiresAt > Date.now()) {
        res.json(memoryStatsCache.data);
        return;
      }

      const [statsRow] = await db
        .select({
          totalAnalyses: sql<number>`count(*)::int`,
          uniqueUsers: sql<number>`count(distinct ${analysesTable.username})::int`,
          avgScore: sql<number>`avg(${analysesTable.score}::numeric)::float`,
        })
        .from(analysesTable);

      const hiringRows = await db
        .select({
          rec: analysesTable.hiringRecommendation,
          cnt: sql<number>`count(*)::int`,
        })
        .from(analysesTable)
        .groupBy(analysesTable.hiringRecommendation);

      const langResult = await db.execute<{ lang: string; cnt: number }>(
        sql`SELECT lang, count(*)::int AS cnt
            FROM ${analysesTable}, unnest(${analysesTable.topLanguages}) AS lang
            GROUP BY lang
            ORDER BY cnt DESC
            LIMIT 10`,
      );

      const hiringBreakdown = { strong_hire: 0, hire: 0, consider: 0, pass: 0 };
      for (const row of hiringRows) {
        const rec = row.rec as keyof typeof hiringBreakdown;
        if (rec in hiringBreakdown) hiringBreakdown[rec] = row.cnt;
      }

      const topLanguages = (langResult.rows ?? []).map((r) => r.lang);

      const payload = {
        totalAnalyses: statsRow?.totalAnalyses ?? 0,
        uniqueUsers: statsRow?.uniqueUsers ?? 0,
        avgScore: Math.round((statsRow?.avgScore ?? 0) * 10) / 10,
        topLanguages,
        hiringBreakdown,
      };

      await redisSet(PLATFORM_STATS_CACHE_KEY, JSON.stringify(payload), PLATFORM_STATS_TTL_SECONDS);
      memoryStatsCache = {
        data: payload,
        expiresAt: Date.now() + PLATFORM_STATS_TTL_SECONDS * 1000,
      };

      res.json(payload);
    } catch (err) {
      next(err);
    }
  }
}
