import fs from 'fs';
import path from 'path';

/** Read a docker secret (/run/secrets/<name>) with an env fallback. */
function readSecret(secretName: string, envName: string): string | undefined {
  try {
    const value = fs.readFileSync(`/run/secrets/${secretName}`, 'utf8').trim();
    if (value) return value;
  } catch {
    /* no secret file */
  }
  const env = process.env[envName];
  return env && env.trim() ? env.trim() : undefined;
}

// Fail-closed: a set variable that yields no valid ids must stop the server,
// not silently disable the allow list.
function parseAllowedUserIds(raw: string | undefined): { ids: Set<number> | null; error?: string } {
  if (raw === undefined || !raw.trim()) return { ids: null }; // not set / explicitly empty -> disabled on purpose
  const ids = raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) {
    return {
      ids: null,
      error: `ALLOWED_USER_IDS is set but contains no valid user ids: "${raw}"`,
    };
  }
  return { ids: new Set(ids) };
}

const allowList = parseAllowedUserIds(process.env.ALLOWED_USER_IDS);

const maxFileSize = Number(process.env.MAX_FILE_SIZE || 50 * 1024 * 1024);
const maxConcurrentUploads = Number(process.env.MAX_CONCURRENT_UPLOADS || 8);
const sendsPerMinute = Number(process.env.SENDS_PER_MIN_PER_USER || 12);
const refreshRateLimit = Number(process.env.REFRESH_RATE_LIMIT_PER_MIN || 30);

function positiveOrDefault(n: number, dflt: number): number {
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

// Fail-closed PORT: garbage must stop the server at startup, not crash
// listen() with a raw TypeError.
function parsePort(raw: string | undefined): { port: number; error?: string } {
  if (raw === undefined || !raw.trim()) return { port: 8080 };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    return { port: 8080, error: `PORT is not a valid port number: "${raw}"` };
  }
  return { port: n };
}
const port = parsePort(process.env.PORT);

// jose accepts "<number>" (seconds) or "<number><unit>" with s|m|h|d|w|y.
function validTtl(raw: string): boolean {
  return /^\d+[smhdwy]?$/.test(raw.trim());
}

export const config = {
  port: port.port,
  portError: port.error,
  telegramToken: readSecret('telegram_bot_token', 'TELEGRAM_BOT_TOKEN'),
  serverSecret: readSecret('server_secret', 'SERVER_SECRET'),
  allowedUserIds: allowList.ids,
  allowedUserIdsError: allowList.error,
  maxFileSize: positiveOrDefault(maxFileSize, 50 * 1024 * 1024),
  // Authorization + Content-Length are checked BEFORE the body is read;
  // this is how many in-flight uploads may occupy memory at once.
  maxConcurrentUploads: positiveOrDefault(maxConcurrentUploads, 8),
  // Per-user cap on /text + /file (the shared bot must not become one
  // user's firehose: Telegram allows ~30 msg/s per bot).
  sendsPerMinutePerUser: positiveOrDefault(sendsPerMinute, 12),
  // X-Forwarded-For is only trusted behind an explicit opt-in, and ONLY
  // with a proxy that appends the real client IP to it (a pass-through
  // proxy lets clients spoof IPs and bypass the rate limits).
  trustProxy: /^(1|true|yes)$/i.test(process.env.TRUST_PROXY || ''),
  telegramBase: process.env.TELEGRAM_API_BASE || 'https://api.telegram.org',
  accessTokenTtl: process.env.ACCESS_TOKEN_TTL || '24h',
  refreshTokenTtl: process.env.REFRESH_TOKEN_TTL || '180d',
  // How long a just-rotated refresh token may be re-exchanged idempotently
  // (two parallel `visend` runs sharing one config both survive the race).
  refreshGraceMs: positiveOrDefault(Number(process.env.REFRESH_GRACE_MS), 60000),
  codeTtlMs: 60 * 60 * 1000, // 1 hour
  maxCodeAttempts: 5,
  connectRateLimit: 10, // requests per minute per IP
  refreshRateLimitPerMin: positiveOrDefault(refreshRateLimit, 30), // per IP
  // The revocation list (POST /logout, theft detection) survives restarts
  // via this file. Set REVOCATION_FILE="" to run purely in-memory.
  revocationFile: process.env.REVOCATION_FILE !== undefined && process.env.REVOCATION_FILE.trim() !== ''
    ? process.env.REVOCATION_FILE.trim()
    : path.join(process.cwd(), 'data', 'revoked-users.json'),
  version: '1.0.0',
};

export function validateConfig(): string[] {
  const problems: string[] = [];
  if (config.allowedUserIdsError) problems.push(config.allowedUserIdsError);
  if (config.portError) problems.push(config.portError);
  if (!validTtl(config.accessTokenTtl)) {
    problems.push(`ACCESS_TOKEN_TTL is not a valid duration: "${config.accessTokenTtl}" (examples: 30m, 12h, 24h)`);
  }
  if (!validTtl(config.refreshTokenTtl)) {
    problems.push(`REFRESH_TOKEN_TTL is not a valid duration: "${config.refreshTokenTtl}" (examples: 7d, 180d)`);
  }
  if (!config.telegramToken) {
    problems.push(
      'TELEGRAM_BOT_TOKEN is not set. Provide it via docker secret "telegram_bot_token" or env TELEGRAM_BOT_TOKEN.'
    );
  }
  if (!config.serverSecret) {
    problems.push(
      'SERVER_SECRET is not set. Provide it via docker secret "server_secret" or env SERVER_SECRET. ' +
        'It signs pairing tokens: keep it stable across restarts (tokens stay valid), change it to revoke all tokens.'
    );
  } else if (config.serverSecret.length < 32) {
    // HS256 is symmetric: a captured JWT allows an offline brute-force of
    // the secret, and a weak secret forges every user's tokens.
    problems.push(
      'SERVER_SECRET is too short (' + config.serverSecret.length + ' chars, need >= 32). ' +
        'Generate one with: head -c 32 /dev/urandom | base64'
    );
  }
  return problems;
}
