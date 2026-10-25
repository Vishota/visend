import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { SignJWT, jwtVerify } from 'jose';
import { config } from './config';

// Pairing tokens: two JWTs (HS256) carrying only user_id ("sub"), a "typ"
// claim (access | refresh) and a "jti" so one cannot be used in place of
// the other. Access tokens are stateless. Refresh tokens are single-use:
// a registry rotates them (see RefreshRegistry) and detects replays.
// "Logout everywhere" on a live server = POST /logout; nuking everything
// (including access tokens) = rotate SERVER_SECRET.

const ISSUER = 'visend-server';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  refreshJti: string;
}

function key(): Uint8Array {
  return new TextEncoder().encode(config.serverSecret as string);
}

async function sign(userId: number, typ: 'access' | 'refresh', ttl: string, jti: string): Promise<string> {
  return new SignJWT({ typ })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(String(userId))
    .setIssuer(ISSUER)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime(ttl)
    .sign(key());
}

export async function createTokenPair(userId: number): Promise<TokenPair> {
  const accessJti = crypto.randomUUID();
  const refreshJti = crypto.randomUUID();
  const [accessToken, refreshToken] = await Promise.all([
    sign(userId, 'access', config.accessTokenTtl, accessJti),
    sign(userId, 'refresh', config.refreshTokenTtl, refreshJti),
  ]);
  return { accessToken, refreshToken, refreshJti };
}

export type VerifyResult =
  | { ok: true; userId: number; jti: string }
  | { ok: false; reason: 'invalid' | 'expired' };

export async function verifyToken(
  token: string,
  expectedTyp: 'access' | 'refresh'
): Promise<VerifyResult> {
  try {
    const { payload } = await jwtVerify(token, key(), {
      algorithms: ['HS256'],
      issuer: ISSUER,
    });
    if (payload.typ !== expectedTyp) return { ok: false, reason: 'invalid' };
    const userId = Number(payload.sub);
    if (!Number.isInteger(userId) || userId <= 0) return { ok: false, reason: 'invalid' };
    if (typeof payload.jti !== 'string' || !payload.jti) return { ok: false, reason: 'invalid' };
    return { ok: true, userId, jti: payload.jti };
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_JWT_EXPIRED') {
      return { ok: false, reason: 'expired' };
    }
    return { ok: false, reason: 'invalid' };
  }
}

function loadRevoked(file: string): Set<number> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && Array.isArray(parsed.revoked)) {
      return new Set(
        (parsed.revoked as unknown[]).filter((n): n is number => Number.isInteger(n) && (n as number) > 0)
      );
    }
    console.warn(`[auth] revocation file ${file} has an unexpected shape - starting empty`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[auth] could not read revocation file ${file}:`, (err as Error).message);
    }
  }
  return new Set();
}

/**
 * Single-use refresh tokens with theft detection:
 *
 * - rotate(): the active jti may be exchanged exactly once and yields the
 *   next pair; the just-retired token keeps answering with the SAME pair
 *   for a short grace window, so two parallel CLI runs sharing one config
 *   both survive instead of kicking each other out.
 * - Replaying a token beyond the grace window is treated as theft: the
 *   whole family is revoked and the user must re-pair.
 * - Revocations (logout and theft detection) are persisted to
 *   REVOCATION_FILE, so they survive a restart: an adopted refresh token
 *   of a revoked user is still rejected. Rotation state (active/retired)
 *   stays in-memory - after a restart the first seen token of a
 *   non-revoked user is adopted, preserving "tokens survive restarts".
 */
export class RefreshRegistry {
  private active = new Map<number, string>(); // userId -> active refresh jti
  private retired = new Map<string, { userId: number; retiredAt: number; pair: TokenPair }>();
  private revokedUsers: Set<number>;

  constructor(
    private graceMs: number = config.refreshGraceMs,
    private persistFile: string | null = config.revocationFile || null
  ) {
    this.revokedUsers = persistFile ? loadRevoked(persistFile) : new Set();
    // Cheap periodic cleanup; entries are few (one per paired user).
    setInterval(() => {
      const cutoff = Date.now() - Math.max(this.graceMs, 60000);
      for (const [jti, entry] of this.retired) {
        if (entry.retiredAt < cutoff) this.retired.delete(jti);
      }
    }, 5 * 60 * 1000).unref();
  }

  /** Atomic-ish persistence of the revocation set; failures are logged, not thrown. */
  private persistRevoked(): void {
    if (!this.persistFile) return;
    try {
      fs.mkdirSync(path.dirname(this.persistFile), { recursive: true });
      const payload = JSON.stringify(
        { revoked: [...this.revokedUsers].sort((a, b) => a - b), savedAt: new Date().toISOString() },
        null,
        2
      );
      const tmp = this.persistFile + '.tmp';
      fs.writeFileSync(tmp, payload);
      fs.renameSync(tmp, this.persistFile);
    } catch (err) {
      console.warn('[auth] could not persist revocation list:', (err as Error).message);
    }
  }

  /** Register a freshly issued pair (from /connect or a completed rotation). */
  issue(userId: number, pair: TokenPair): void {
    if (this.revokedUsers.delete(userId)) this.persistRevoked();
    this.active.set(userId, pair.refreshJti);
  }

  /**
   * Exchange a refresh token for the next pair. Returns null when the token
   * is not acceptable (replayed, revoked or superseded) - the caller maps
   * that to a 401 "run visend setup again".
   */
  async rotate(userId: number, jti: string): Promise<TokenPair | null> {
    if (this.revokedUsers.has(userId)) return null;
    const activeJti = this.active.get(userId);
    if (activeJti === jti) {
      const pair = await createTokenPair(userId);
      this.active.set(userId, pair.refreshJti);
      this.retired.set(jti, { userId, retiredAt: Date.now(), pair });
      return pair;
    }
    const retiredEntry = this.retired.get(jti);
    if (retiredEntry) {
      if (
        retiredEntry.userId === userId &&
        Date.now() - retiredEntry.retiredAt <= this.graceMs
      ) {
        return retiredEntry.pair; // idempotent replay inside the grace window
      }
      // Replay beyond the grace window: assume theft, kill the family.
      console.warn(
        `[auth] refresh token replay detected for user ${userId} - family revoked`
      );
      this.revokedUsers.add(userId);
      this.persistRevoked();
      this.active.delete(userId);
      this.retired.delete(jti);
      return null;
    }
    if (activeJti === undefined) {
      // Unknown token, no active one: issued before a restart - adopt it
      // (revoked users never get this far).
      const pair = await createTokenPair(userId);
      this.active.set(userId, pair.refreshJti);
      this.retired.set(jti, { userId, retiredAt: Date.now(), pair });
      return pair;
    }
    return null; // superseded by a newer token
  }

  /** Revoke every refresh token of a user (POST /logout). */
  logout(userId: number): void {
    this.revokedUsers.add(userId);
    this.persistRevoked();
    this.active.delete(userId);
  }
}
