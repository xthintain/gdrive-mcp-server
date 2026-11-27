import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { checkAuthStatus, persistToken } from "../src/auth/oauth.js";
import type { AppConfig } from "../src/config.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("checkAuthStatus refresh-token expiry estimate", () => {
  let dir: string;
  let config: AppConfig;

  const writeCredentials = () =>
    fs.writeFileSync(
      config.credentialsPath,
      JSON.stringify({ installed: { client_id: "id", client_secret: "secret" } })
    );

  const writeToken = (tokens: Record<string, unknown>) =>
    fs.writeFileSync(config.tokenPath, JSON.stringify(tokens));

  const baseToken = (overrides: Record<string, unknown> = {}) => ({
    access_token: "access",
    refresh_token: "refresh",
    scope: "https://www.googleapis.com/auth/drive",
    expiry_date: Date.now() + 60 * 60 * 1000,
    ...overrides,
  });

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdrive-auth-status-"));
    config = {
      credentialsPath: path.join(dir, "credentials.json"),
      tokenPath: path.join(dir, "token.json"),
      oauthPort: 3456,
      maxReadBytes: 10 * 1024 * 1024,
      refreshTokenTtlDays: 7,
      refreshWarningDays: 2,
    };
    writeCredentials();
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    config.refreshTokenTtlDays = 7;
    config.refreshWarningDays = 2;
  });

  it("reports a fresh token as valid with the full TTL remaining", () => {
    writeToken(baseToken({ gdrive_refresh_issued_at: new Date().toISOString() }));

    const status = checkAuthStatus(config);

    assert.equal(status.needsReauth, false);
    assert.equal(status.refreshTokenExpiringSoon, false);
    assert.equal(status.refreshTokenDaysLeft, 7);
    assert.equal(status.refreshTokenExpiryKnown, true);
    assert.ok(status.refreshTokenExpiresAt);
  });

  it("flags a token that is inside the warning window", () => {
    const issuedAt = new Date(Date.now() - 6 * DAY_MS).toISOString();
    writeToken(baseToken({ gdrive_refresh_issued_at: issuedAt }));

    const status = checkAuthStatus(config);

    assert.equal(status.needsReauth, false);
    assert.equal(status.refreshTokenExpiringSoon, true);
    assert.equal(status.refreshTokenDaysLeft, 1);
  });

  it("marks an expired refresh token as needing re-authorization", () => {
    const issuedAt = new Date(Date.now() - 8 * DAY_MS).toISOString();
    writeToken(baseToken({ gdrive_refresh_issued_at: issuedAt }));

    const status = checkAuthStatus(config);

    assert.equal(status.needsReauth, true);
    assert.equal(status.refreshTokenDaysLeft, 0);
  });

  it("disables the estimate when the TTL is 0", () => {
    config.refreshTokenTtlDays = 0;
    const issuedAt = new Date(Date.now() - 30 * DAY_MS).toISOString();
    writeToken(baseToken({ gdrive_refresh_issued_at: issuedAt }));

    const status = checkAuthStatus(config);

    assert.equal(status.needsReauth, false);
    assert.equal(status.refreshTokenExpiringSoon, false);
    assert.equal(status.refreshTokenExpiresAt, undefined);
  });

  it("reports unknown expiry for a token with no recorded issue time", () => {
    writeToken(baseToken());

    const status = checkAuthStatus(config);

    assert.equal(status.refreshTokenExpiryKnown, false);
    assert.equal(status.refreshTokenExpiresAt, undefined);
    assert.equal(status.refreshTokenExpiringSoon, false);
    assert.equal(status.needsReauth, false);
  });

  it("never infers the issue time from file mtime, which token refreshes bump", () => {
    writeToken(baseToken());
    // A recently rewritten file (an access-token refresh) and an old one must
    // produce the same answer: unknown, not "fresh" and not "expired".
    const eightDaysAgo = new Date(Date.now() - 8 * DAY_MS);
    fs.utimesSync(config.tokenPath, eightDaysAgo, eightDaysAgo);
    const oldMtimeStatus = checkAuthStatus(config);

    fs.utimesSync(config.tokenPath, new Date(), new Date());
    const recentMtimeStatus = checkAuthStatus(config);

    assert.equal(oldMtimeStatus.refreshTokenExpiryKnown, false);
    assert.equal(oldMtimeStatus.needsReauth, false);
    assert.equal(recentMtimeStatus.refreshTokenExpiryKnown, false);
    assert.equal(recentMtimeStatus.needsReauth, false);
    const persisted = JSON.parse(fs.readFileSync(config.tokenPath, "utf8"));
    assert.equal(persisted.gdrive_refresh_issued_at, undefined);
  });

  it("restarts the refresh-token clock on interactive authorization", () => {
    // Covered in detail by the persistToken suite below.
    const issuedAt = new Date(Date.now() - 3 * DAY_MS).toISOString();
    writeToken(baseToken({ gdrive_refresh_issued_at: issuedAt }));
    persistToken(
      config.tokenPath,
      { access_token: "access", refresh_token: "refresh" },
      { newAuthorization: true }
    );

    const status = checkAuthStatus(config);

    assert.equal(status.refreshTokenDaysLeft, 7);
    assert.notEqual(status.refreshTokenIssuedAt, issuedAt);
  });

  it("requires re-authorization when the token has no refresh token", () => {
    const tokens = baseToken();
    delete (tokens as Record<string, unknown>).refresh_token;
    writeToken(tokens);

    const status = checkAuthStatus(config);

    assert.equal(status.needsReauth, true);
    assert.equal(status.hasRefreshToken, false);
  });
});

describe("persistToken refresh issue time", () => {
  let dir: string;
  let tokenPath: string;

  const read = () => JSON.parse(fs.readFileSync(tokenPath, "utf8"));

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdrive-persist-token-"));
    tokenPath = path.join(dir, "token.json");
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the issue time across a plain access-token refresh", () => {
    const issuedAt = new Date(Date.now() - 3 * DAY_MS).toISOString();
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({
        access_token: "old",
        refresh_token: "same",
        gdrive_refresh_issued_at: issuedAt,
      })
    );

    persistToken(tokenPath, { access_token: "new", expiry_date: Date.now() + 3_600_000 });

    assert.equal(read().gdrive_refresh_issued_at, issuedAt);
    assert.equal(read().refresh_token, "same");
  });

  it("does not invent an issue time when no refresh token is present", () => {
    fs.rmSync(tokenPath, { force: true });

    persistToken(tokenPath, { access_token: "only" }, { newAuthorization: true });

    assert.equal(read().gdrive_refresh_issued_at, undefined);
  });
});
