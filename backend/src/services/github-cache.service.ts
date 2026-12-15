/**
 * Shared layered cache service (Redis primary + bounded in-memory fallback).
 */

import { logger } from "../lib/logger";
import { redisGet, redisSet, redisDel } from "../config/redis";

export const CACHE_TTL_SECONDS = 1800; // 30 minutes
const MAX_MEMORY_ENTRIES = 500;

const memoryCache = new Map<string, { data: unknown; expiresAt: number }>();

function cacheKey(username: string): string {
  return `github:${username.toLowerCase()}`;
}

export async function getCachedKey<T = unknown>(
  key: string,
): Promise<{ data: T; source: "redis" | "memory" } | null> {
  const raw = await redisGet(key);
  if (raw) {
    try {
      return { data: JSON.parse(raw) as T, source: "redis" };
    } catch {
      // corrupt entry — fall through
    }
  }

  const mem = memoryCache.get(key);
  if (mem) {
    if (mem.expiresAt > Date.now()) {
      return { data: mem.data as T, source: "memory" };
    }
    memoryCache.delete(key);
  }

  return null;
}

export async function setCachedKey(
  key: string,
  data: unknown,
  ttlSeconds = CACHE_TTL_SECONDS,
): Promise<void> {
  await redisSet(key, JSON.stringify(data), ttlSeconds);

  if (!memoryCache.has(key) && memoryCache.size >= MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey !== undefined) memoryCache.delete(oldestKey);
  }
  memoryCache.set(key, {
    data,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

export async function delCachedKey(key: string): Promise<void> {
  await redisDel(key);
  memoryCache.delete(key);
}

export async function getCached(
  username: string,
): Promise<{ data: unknown; source: "redis" | "memory" } | null> {
  const key = cacheKey(username);
  const hit = await getCachedKey(key);
  if (hit) {
    logger.info({ username, key, source: hit.source }, "[CACHE HIT] Returning cached GitHub data");
    return hit;
  }
  logger.info({ username, key }, "[CACHE MISS] Fetching fresh data from GitHub API");
  return null;
}

export async function setCached(username: string, data: unknown): Promise<void> {
  const key = cacheKey(username);
  await setCachedKey(key, data, CACHE_TTL_SECONDS);
  logger.info({ username, key, ttl: CACHE_TTL_SECONDS }, "[CACHE SET] Stored in Redis + memory");
}

export async function invalidateCache(username: string): Promise<void> {
  const key = cacheKey(username);
  await delCachedKey(key);
  logger.info({ username, key }, "[CACHE INVALIDATE] Cleared Redis + memory entries");
}

export function getMemoryCacheStats(): { size: number; keys: string[] } {
  const now = Date.now();
  for (const [k, v] of memoryCache) {
    if (v.expiresAt <= now) memoryCache.delete(k);
  }
  return { size: memoryCache.size, keys: [...memoryCache.keys()] };
}
