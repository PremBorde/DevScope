import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { calculateScore } from "../services/scoring.service";
import { normalizeGithubUsername } from "../middleware/validate-username";
import { createAuthToken, verifyAuthToken } from "../lib/auth-token";

describe("scoring.service", () => {
  it("allows completeness to reach 10 and total to reach 100 for a top profile", () => {
    const nowIso = new Date().toISOString();
    const user = {
      login: "topdev",
      name: "Top Dev",
      avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
      bio: "Building distributed systems and open-source developer tools.",
      location: "San Francisco",
      blog: "https://example.dev",
      public_repos: 12,
      followers: 5000,
      following: 10,
      created_at: "2015-01-01T00:00:00Z",
      html_url: "https://github.com/topdev",
    };

    const repos = Array.from({ length: 12 }, (_, i) => ({
      name: `repo-${i}`,
      description: "A comprehensive open-source toolkit with full documentation and benchmarks.",
      language: ["TypeScript", "Rust", "Go", "Python", "TypeScript", "Rust", "Go", "Python", "Java", "C++", "C", "Kotlin"][i],
      stargazers_count: 600,
      forks_count: 100,
      updated_at: nowIso,
      pushed_at: nowIso,
      size: 500,
      homepage: "https://example.dev",
      license: { spdx_id: "MIT" },
      topics: ["cli", "tools"],
      archived: false,
      hasRealReadme: true,
      readmeBytes: 1200,
      fork: false,
    }));

    const langDist = Object.fromEntries(
      ["TypeScript", "Rust", "Go", "Python", "Java", "C++", "C", "Kotlin"].map((l) => [l, 12.5]),
    );
    const result = calculateScore(user, repos, langDist);

    assert.equal(result.breakdown.completeness.score, 10);
    assert.equal(result.total, 100);
  });

  it("does not fake README credit from long descriptions when hasRealReadme is false", () => {
    const nowIso = new Date().toISOString();
    const user = {
      login: "noreadme",
      name: "No Readme",
      avatar_url: "https://avatars.githubusercontent.com/u/2?v=4",
      bio: "Testing real README verification.",
      location: "NYC",
      blog: "https://example.dev",
      public_repos: 1,
      followers: 0,
      following: 0,
      created_at: nowIso,
      html_url: "https://github.com/noreadme",
    };

    const result = calculateScore(
      user,
      [
        {
          name: "app",
          description: "This is a very long description over forty characters that used to fake a README.",
          language: "TypeScript",
          stargazers_count: 0,
          forks_count: 0,
          updated_at: nowIso,
          pushed_at: nowIso,
          size: 100,
          hasRealReadme: false,
          readmeBytes: 0,
          fork: false,
        },
      ],
      { TypeScript: 100 },
    );

    assert.equal(result.breakdown.repoQuality.sub.readmeQuality.value, 0);
    assert.equal(result.meta.readmeCoverage, 0);
  });

  it("handles empty repos without NaN", () => {
    const user = {
      login: "newbie",
      name: null,
      avatar_url: "https://avatars.githubusercontent.com/identicon/1",
      bio: null,
      location: null,
      blog: null,
      public_repos: 0,
      followers: 0,
      following: 0,
      created_at: new Date().toISOString(),
      html_url: "https://github.com/newbie",
    };

    const result = calculateScore(user, [], {});
    assert.ok(Number.isFinite(result.total));
    assert.equal(result.breakdown.repoQuality.score, 0);
  });
});

describe("normalizeGithubUsername", () => {
  it("normalizes valid usernames to lowercase", () => {
    assert.equal(normalizeGithubUsername("  Torvalds "), "torvalds");
    assert.equal(normalizeGithubUsername("user-123"), "user-123");
  });

  it("rejects invalid or malicious usernames", () => {
    assert.throws(() => normalizeGithubUsername(""), /required/);
    assert.throws(() => normalizeGithubUsername("-bad"), /Invalid GitHub username/);
    assert.throws(() => normalizeGithubUsername("bad-"), /Invalid GitHub username/);
    assert.throws(() => normalizeGithubUsername("a--b"), /consecutive hyphens/);
    assert.throws(() => normalizeGithubUsername("<script>alert(1)</script>"), /Invalid GitHub username/);
    assert.throws(() => normalizeGithubUsername("a".repeat(40)), /39 characters/);
  });
});

describe("auth tokens", () => {
  it("signs and verifies valid tokens, and rejects tampered tokens", () => {
    const token = createAuthToken({ id: "00000000-0000-0000-0000-000000000001", username: "alice", role: "developer" });
    const verified = verifyAuthToken(token);
    assert.ok(verified);
    assert.equal(verified.username, "alice");

    const [payload, sig] = token.split(".");
    const tampered = `${payload}.${sig.slice(0, -2)}xx`;
    assert.equal(verifyAuthToken(tampered), null);
  });
});
