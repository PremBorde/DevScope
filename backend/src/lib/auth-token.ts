import crypto from "crypto";
import { getSessionSecret } from "../config/session";

export function createAuthToken(user: any): string {
  const payload = JSON.stringify({
    id: user.id || `user_${user.username}`,
    githubId: String(user.githubId || user.id || ""),
    username: user.username,
    email: user.email || null,
    displayName: user.displayName || null,
    avatarUrl: user.avatarUrl || null,
    profileUrl: user.profileUrl || `https://github.com/${user.username}`,
    role: user.role || "developer",
    permissions: user.permissions || [
      "roadmap:save",
      "interview:generate",
      "resume:generate",
      "badge:embed",
      "dashboard:history",
    ],
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  });
  const b64Payload = Buffer.from(payload).toString("base64url");
  const signature = crypto.createHmac("sha256", getSessionSecret()).update(b64Payload).digest("base64url");
  return `${b64Payload}.${signature}`;
}

export function verifyAuthToken(token: string) {
  try {
    const [b64Payload, signature] = token.split(".");
    if (!b64Payload || !signature) return null;
    const expected = crypto.createHmac("sha256", getSessionSecret()).update(b64Payload).digest("base64url");
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      return null;
    }
    const data = JSON.parse(Buffer.from(b64Payload, "base64url").toString());
    if (data.exp && data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}
