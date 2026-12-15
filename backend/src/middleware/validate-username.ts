import { Request, Response, NextFunction } from "express";
import { AppError } from "../lib/errors";

/**
 * GitHub username rules:
 *  - 1–39 characters
 *  - Alphanumeric and hyphens only
 *  - Cannot start or end with a hyphen
 *  - No consecutive hyphens (GitHub's actual rule)
 */
const GITHUB_USERNAME_RE =
  /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$|^[a-zA-Z0-9]$/;

/**
 * Validates and normalizes a GitHub username string to lowercase.
 * Throws AppError(400) if invalid.
 */
export function normalizeGithubUsername(rawInput: string, fieldLabel = "Username"): string {
  const raw = rawInput.trim();

  if (!raw) {
    throw new AppError(400, "validation_error", `${fieldLabel} is required`);
  }
  if (raw.length > 39) {
    throw new AppError(400, "validation_error", `${fieldLabel} must be 39 characters or fewer`);
  }
  if (!GITHUB_USERNAME_RE.test(raw)) {
    throw new AppError(
      400,
      "validation_error",
      `Invalid GitHub username${fieldLabel !== "Username" ? ` (${fieldLabel})` : ""}. Use only letters, numbers, and hyphens (no leading/trailing hyphens).`,
    );
  }
  if (/--/.test(raw)) {
    throw new AppError(400, "validation_error", "GitHub usernames cannot contain consecutive hyphens");
  }

  return raw.toLowerCase();
}

/**
 * Returns middleware that validates a username path param.
 * Normalises it to lowercase on req.params after passing.
 *
 * @example  router.get("/:username", validateUsername(), handler)
 */
export function validateUsername(paramName = "username") {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      req.params[paramName] = normalizeGithubUsername(
        (req.params[paramName] as string) ?? "",
      );
      next();
    } catch (err) {
      next(err);
    }
  };
}
