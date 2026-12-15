import { Router, Request, Response, NextFunction } from "express";
import { redisGet, redisSet } from "../config/redis";
import { AppError } from "../lib/errors";
import { requireAuth, requireOwnerOrAdmin } from "../middleware/auth";

const router = Router();
const MAX_PROGRESS_ENTRIES = 500;
const inMemoryProgress = new Map<string, { checked: string[]; updatedAt: string }>();

function progressKey(username: string): string {
  return `roadmap-progress:${username.toLowerCase()}`;
}

// GET /api/ai/roadmap/progress/:username
router.get("/progress/:username", async (req: Request, res: Response, next: NextFunction) => {
  const rawParam = req.params.username;
  const usernameParam = Array.isArray(rawParam) ? rawParam[0] : rawParam;
  const username = String(usernameParam ?? "").trim();
  if (!username) {
    return next(new AppError(400, "validation_error", "Username is required"));
  }

  const key = progressKey(username);
  const raw = await redisGet(key);

  if (raw) {
    try {
      return res.json(JSON.parse(raw));
    } catch {
      // corrupt — fallback
    }
  }

  const mem = inMemoryProgress.get(username.toLowerCase());
  if (mem) {
    return res.json(mem);
  }

  return res.json({ username: username.toLowerCase(), checked: [], updatedAt: new Date().toISOString() });
});

// POST /api/ai/roadmap/progress/:username
router.post(
  "/progress/:username",
  requireAuth,
  requireOwnerOrAdmin("username"),
  async (req: Request, res: Response, next: NextFunction) => {
    const rawParam = req.params.username;
    const usernameParam = Array.isArray(rawParam) ? rawParam[0] : rawParam;
    const username = String(usernameParam ?? "").trim();
    if (!username) {
      return next(new AppError(400, "validation_error", "Username is required"));
    }

    const { checked } = req.body as { checked: string[] };
    if (!Array.isArray(checked)) {
      return next(new AppError(400, "validation_error", "checked must be an array of task IDs"));
    }

    const payload = {
      username: username.toLowerCase(),
      checked,
      updatedAt: new Date().toISOString(),
    };

    const key = progressKey(username);
    await redisSet(key, JSON.stringify(payload), 60 * 60 * 24 * 30); // 30 days retention
    if (!inMemoryProgress.has(username.toLowerCase()) && inMemoryProgress.size >= MAX_PROGRESS_ENTRIES) {
      const oldestKey = inMemoryProgress.keys().next().value;
      if (oldestKey !== undefined) inMemoryProgress.delete(oldestKey);
    }
    inMemoryProgress.set(username.toLowerCase(), payload);

    return res.json(payload);
  },
);

export default router;
