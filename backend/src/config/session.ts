import crypto from "crypto";

const isProd = process.env.NODE_ENV === "production";

let cachedSecret: string | null = null;

/**
 * Returns the session/token signing secret.
 * Throws in production if SESSION_SECRET is not configured.
 * Generates an ephemeral per-process secret in development if unset.
 */
export function getSessionSecret(): string {
  if (cachedSecret) return cachedSecret;

  const envSecret = process.env.SESSION_SECRET?.trim();
  if (envSecret) {
    cachedSecret = envSecret;
    return cachedSecret;
  }

  if (isProd) {
    throw new Error("SESSION_SECRET environment variable is required in production");
  }

  console.warn("SESSION_SECRET not set — using ephemeral dev secret. Set it before deploying.");
  cachedSecret = crypto.randomBytes(32).toString("hex");
  return cachedSecret;
}
