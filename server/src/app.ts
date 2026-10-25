import express, { Request, Response, NextFunction } from 'express';
import { config } from './config';
import { CodeStore } from './codes';
import { createTokenPair, verifyToken, RefreshRegistry } from './auth';
import { TelegramError, getMe, sendMessage, sendDocument } from './telegram';

export function buildApp(deps: {
  codes: CodeStore;
  startedAt: number;
  botUsername: string | null;
}) {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req: Request, res: Response, next: NextFunction) => {
    // Never let browsers sniff a JSON API response into HTML/JS.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  // Only trust X-Forwarded-For when explicitly opted in (behind a TLS proxy
  // that APPENDS the real client IP - a pass-through proxy would let clients
  // spoof their address and bypass the rate limits below).
  app.set('trust proxy', config.trustProxy ? 1 : false);

  const refreshRegistry = new RefreshRegistry();

  // ---- tiny in-memory sliding-window rate limiter (per IP, per minute) ----
  // Hard cap on tracked IPs: without one, a spoofed-XFF flood (misconfigured
  // proxy) could grow the map unbounded.
  const MAX_TRACKED_IPS = 10000;

  function makeLimiter(limitPerMinute: number) {
    const hits = new Map<string, number[]>();
    setInterval(() => {
      const cutoff = Date.now() - 60000;
      for (const [ip, stamps] of hits) {
        const fresh = stamps.filter((t) => t > cutoff);
        if (fresh.length === 0) hits.delete(ip);
        else hits.set(ip, fresh);
      }
    }, 60000).unref();

    let warned = false;
    return function limited(ip: string): boolean {
      const now = Date.now();
      const cutoff = now - 60000;
      const stamps = (hits.get(ip) || []).filter((t) => t > cutoff);
      hits.set(ip, stamps);
      if (hits.size > MAX_TRACKED_IPS) {
        if (!warned) {
          warned = true;
          console.warn('[http] rate-limit map exceeded ' + MAX_TRACKED_IPS + ' IPs - check your proxy');
        }
        return true;
      }
      if (stamps.length >= limitPerMinute) return true;
      stamps.push(now);
      hits.set(ip, stamps);
      return false;
    };
  }

  const connectLimited = makeLimiter(config.connectRateLimit);
  const refreshLimited = makeLimiter(config.refreshRateLimitPerMin);

  // ---- per-user cap on /text + /file (authenticated firehose guard) ----
  const userHits = new Map<number, number[]>();
  setInterval(() => {
    const cutoff = Date.now() - 60000;
    for (const [userId, stamps] of userHits) {
      const fresh = stamps.filter((t) => t > cutoff);
      if (fresh.length === 0) userHits.delete(userId);
      else userHits.set(userId, fresh);
    }
  }, 60000).unref();

  function userLimited(userId: number): boolean {
    const now = Date.now();
    const cutoff = now - 60000;
    const stamps = (userHits.get(userId) || []).filter((t) => t > cutoff);
    if (stamps.length >= config.sendsPerMinutePerUser) {
      userHits.set(userId, stamps);
      return true;
    }
    stamps.push(now);
    userHits.set(userId, stamps);
    return false;
  }

  function fail(res: Response, status: number, error: string, description?: string, extra?: object) {
    res.status(status).json({ ok: false, error, ...(description ? { description } : {}), ...extra });
  }

  // ---- upload gate: auth + declared size BEFORE the body enters memory ----
  let inFlightUploads = 0;

  /**
   * Reject a request before its body is read. The response is flushed first
   * (with a short grace window) and only then the socket is torn down, so
   * the client reliably receives the error while megabytes never enter
   * memory: the request stream stays unconsumed and TCP backpressure stalls
   * the sender.
   */
  function rejectEarly(
    res: Response,
    req: Request,
    status: number,
    error: string,
    description: string,
    extra?: object
  ) {
    res.setHeader('Connection', 'close');
    res.status(status).json({ ok: false, error, description, ...(extra || {}) });
    const kill = () => req.destroy();
    res.on('finish', () => setTimeout(kill, 100).unref());
    setTimeout(kill, 15000).unref();
  }

  /**
   * Runs before express.raw: verifies the Bearer token and the declared
   * Content-Length from headers alone, enforces the per-user send cap and
   * how many uploads may be in flight at once - so an anonymous, throttled
   * or oversized request is answered (and its connection dropped) without
   * buffering megabytes.
   */
  function uploadGate(req: Request, res: Response, _next: NextFunction) {
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) {
      rejectEarly(res, req, 401, 'unauthorized', 'Missing Authorization: Bearer <token> header.');
      return;
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > config.maxFileSize) {
      rejectEarly(res, req, 413, 'file_too_large', 'The file exceeds the server size limit.', {
        max_file_size: config.maxFileSize,
      });
      return;
    }
    verifyToken(match[1], 'access')
      .then((result) => {
        if (!result.ok) {
          const error = result.reason === 'expired' ? 'token_expired' : 'unauthorized';
          const description =
            result.reason === 'expired'
              ? 'Access token expired. Use the refresh token (POST /refresh) or run `visend setup` again.'
              : 'Invalid or revoked token. Run `visend setup` again.';
          rejectEarly(res, req, 401, error, description);
          return;
        }
        const userId = result.userId;
        // Concurrency first: a rejection here must not consume a per-user
        // rate stamp (the request never entered the upload path).
        if (inFlightUploads >= config.maxConcurrentUploads) {
          rejectEarly(res, req, 429, 'too_many_uploads', 'Too many concurrent uploads; retry in a moment.');
          return;
        }
        if (userLimited(userId)) {
          rejectEarly(res, req, 429, 'rate_limited',
            'Too many sends from this user in the last minute; retry shortly.', { retry_after: 60 });
          return;
        }
        // Take the slot and arm the release handlers in the same tick:
        // nothing awaits between the check and the arming, so an aborted
        // client cannot leak the slot.
        inFlightUploads++;
        let released = false;
        const release = () => {
          if (!released) {
            released = true;
            inFlightUploads--;
          }
        };
        res.on('finish', release);
        res.on('close', release);
        (req as Request & { userId?: number }).userId = userId;
        _next();
      })
      .catch(() => {
        rejectEarly(res, req, 401, 'unauthorized', 'Invalid or revoked token. Run `visend setup` again.');
      });
  }

  /** Bearer-only auth for small JSON-empty endpoints (no upload slot). */
  async function requireAuth(req: Request, res: Response, next: NextFunction) {
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) {
      fail(res, 401, 'unauthorized', 'Missing Authorization: Bearer <token> header.');
      return;
    }
    try {
      const result = await verifyToken(match[1], 'access');
      if (!result.ok) {
        fail(res, 401, result.reason === 'expired' ? 'token_expired' : 'unauthorized',
          'Invalid or expired token. Run `visend setup` again.');
        return;
      }
      (req as Request & { userId?: number }).userId = result.userId;
      next();
    } catch {
      fail(res, 401, 'unauthorized', 'Invalid token. Run `visend setup` again.');
    }
  }

  // ------------------------------- public -------------------------------

  app.get('/status', (_req, res) => {
    res.json({
      ok: true,
      service: 'visend-server',
      version: config.version,
      uptime_seconds: Math.floor((Date.now() - deps.startedAt) / 1000),
    });
  });

  app.get('/config', (_req, res) => {
    // The bot link is fetched from Telegram (getMe), never hardcoded.
    const bot = deps.botUsername ? `https://t.me/${deps.botUsername}` : null;
    res.json({ ok: true, max_file_size: config.maxFileSize, bot });
  });

  app.post(
    '/connect',
    // Rate limit from the socket before spending cycles on body parsing.
    (req: Request, res: Response, next: NextFunction) => {
      if (connectLimited(req.ip || req.socket.remoteAddress || 'unknown')) {
        fail(res, 429, 'rate_limited', 'Too many connect attempts from your IP; wait a minute.');
        return;
      }
      next();
    },
    express.json({ limit: '4kb' }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = Number(req.body && req.body.user_id);
        const code = String((req.body && req.body.code) || '').toUpperCase();
        if (!Number.isInteger(userId) || userId <= 0 || !/^[A-Z0-9]{1,32}$/.test(code)) {
          fail(res, 400, 'bad_request', 'Body must be JSON: {"user_id": <number>, "code": "<string>"}');
          return;
        }
        if (config.allowedUserIds && !config.allowedUserIds.has(userId)) {
          fail(res, 403, 'not_allowed', 'This server is restricted; your user id is not on the allow list.');
          return;
        }
        const verdict = deps.codes.verify(userId, code);
        if (verdict === 'burned') {
          fail(res, 410, 'code_burned', 'Too many wrong attempts - the code is burned. Send /start to the bot for a new one.');
          return;
        }
        if (verdict !== 'ok') {
          fail(res, 403, 'invalid_code', 'Wrong code or user id. Send /start to the bot again.');
          return;
        }
        const pair = await createTokenPair(userId);
        refreshRegistry.issue(userId, pair);
        console.log(`[auth] user ${userId} paired`);
        res.json({ ok: true, token: pair.accessToken, refresh_token: pair.refreshToken });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/refresh',
    // Unauthenticated endpoint: rate limit before the JWT HMAC work.
    (req: Request, res: Response, next: NextFunction) => {
      if (refreshLimited(req.ip || req.socket.remoteAddress || 'unknown')) {
        fail(res, 429, 'rate_limited', 'Too many refresh attempts from your IP; wait a minute.');
        return;
      }
      next();
    },
    express.json({ limit: '1kb' }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const header = req.headers.authorization || '';
        const match = /^Bearer\s+(.+)$/i.exec(header);
        if (!match) {
          fail(res, 401, 'unauthorized', 'Missing Authorization: Bearer <refresh token> header.');
          return;
        }
        const result = await verifyToken(match[1], 'refresh');
        if (!result.ok) {
          const error = result.reason === 'expired' ? 'token_expired' : 'unauthorized';
          fail(
            res,
            401,
            error,
            result.reason === 'expired'
              ? 'Refresh token expired. Run `visend setup` again.'
              : 'Invalid refresh token. Run `visend setup` again.'
          );
          return;
        }
        // Single-use rotation with a short idempotent grace window; a
        // replay beyond it revokes the family (see RefreshRegistry).
        const pair = await refreshRegistry.rotate(result.userId, result.jti);
        if (!pair) {
          fail(res, 401, 'unauthorized',
            'Refresh token was already used, revoked or superseded. Run `visend setup` again.');
          return;
        }
        res.json({ ok: true, token: pair.accessToken, refresh_token: pair.refreshToken });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post('/logout', requireAuth, (req: Request, res: Response) => {
    const userId = (req as Request & { userId?: number }).userId as number;
    refreshRegistry.logout(userId);
    console.log(`[auth] user ${userId} logged out (refresh tokens revoked)`);
    res.json({ ok: true, description: 'Refresh tokens revoked. Already-issued access tokens stay valid until they expire.' });
  });

  // ------------------------------ authenticated ------------------------------

  // Raw-bytes endpoints: accept any Content-Type (the body is the payload).
  // Clients may omit Content-Type entirely, hence type: () => true.
  const rawLimitMb = Math.ceil(config.maxFileSize / 1024 / 1024) + 1;
  const rawBody = express.raw({ type: () => true, limit: `${rawLimitMb}mb` });

  app.post(
    '/text',
    uploadGate,
    rawBody,
    async (req: Request, res: Response) => {
      const userId = (req as Request & { userId?: number }).userId as number;
      const body = req.body as Buffer;
      // Decode exactly once; reuse for both the emptiness and length checks.
      const text = body ? body.toString('utf8') : '';
      if (!text.trim()) {
        fail(res, 400, 'empty_text', 'Request body is empty.');
        return;
      }
      // Chunked bodies (no Content-Length) bypass the early gate; keep the
      // post-buffer check symmetric with /file.
      if (body.length > config.maxFileSize) {
        fail(res, 413, 'file_too_large', 'The request exceeds the server size limit.', {
          max_file_size: config.maxFileSize,
        });
        return;
      }
      // Telegram hard-caps messages at 4096 characters; the CLI already
      // falls back to /file, this guards direct API use.
      if (text.length > 4096) {
        fail(res, 413, 'text_too_long',
          'Text is longer than Telegram\u2019s 4096-character limit. Send it via POST /file instead.');
        return;
      }
      try {
        const result = await sendMessage(userId, text);
        console.log(`[send] user=${userId} kind=text bytes=${body.length} message_id=${result.message_id}`);
        res.json({ ok: true, message_id: result.message_id });
      } catch (err) {
        console.error(`[send] user=${userId} kind=text failed: ${(err as Error).message}`);
        telegramFailure(res, err);
      }
    }
  );

  app.post(
    '/file',
    uploadGate,
    rawBody,
    async (req: Request, res: Response) => {
      const userId = (req as Request & { userId?: number }).userId as number;
      const body = req.body as Buffer;
      if (!body || !body.length) {
        fail(res, 400, 'empty_file', 'Request body is empty.');
        return;
      }
      if (body.length > config.maxFileSize) {
        fail(res, 413, 'file_too_large', 'The file exceeds the server size limit.', {
          max_file_size: config.maxFileSize,
        });
        return;
      }
      const name = (req.query.name && String(req.query.name)) || 'visend.txt';
      try {
        const result = await sendDocument(userId, body, name);
        console.log(`[send] user=${userId} kind=file bytes=${body.length} name="${name.slice(0, 64)}" message_id=${result.message_id}`);
        res.json({ ok: true, message_id: result.message_id });
      } catch (err) {
        console.error(`[send] user=${userId} kind=file failed: ${(err as Error).message}`);
        telegramFailure(res, err);
      }
    }
  );

  function telegramFailure(res: Response, err: unknown) {
    if (err instanceof TelegramError) {
      // Telegram's own bot-side file limit. Include max_file_size so the
      // CLI can state the real number instead of "unknown limit" - the
      // rejection came from Telegram's 50 MB bot cap, not this server.
      if (err.errorCode === 413 || /file is too big/i.test(err.message)) {
        fail(res, 413, 'file_too_large', 'Telegram rejected the file (the Telegram bot upload limit is 50 MB): ' + err.message, {
          max_file_size: 50 * 1024 * 1024,
        });
        return;
      }
      // Propagate upstream flood limits instead of masking them as 502.
      if (err.errorCode === 429) {
        const retryAfter = (err.parameters as { retry_after?: number } | undefined)?.retry_after;
        fail(res, 429, 'rate_limited', 'Telegram is rate-limiting this bot; retry later.',
          retryAfter ? { retry_after: retryAfter } : undefined);
        return;
      }
      if (err.errorCode === 403 && /bot was blocked|chat not found/i.test(err.message)) {
        fail(res, 422, 'chat_unavailable', 'The user has not started the bot or blocked it.');
        return;
      }
      res.status(502).json({ ok: false, error: 'telegram', description: err.message });
      return;
    }
    console.error('[http] internal error:', err);
    res.status(500).json({ ok: false, error: 'internal', description: 'Internal server error.' });
  }

  app.use((_req: Request, res: Response) => {
    fail(res, 404, 'not_found', 'Unknown endpoint. See https://github.com/vishota/visend');
  });

  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    // Full details go to the logs only; clients get a generic message.
    console.error('[http] unhandled error:', err.stack || err.message);
    if (res.headersSent) return;
    // Body-parser errors carry their own status (400 malformed JSON,
    // 413 over the raw limit) - honor them instead of a 500.
    const parserError = err as Error & { statusCode?: number; status?: number };
    const status = parserError.statusCode || parserError.status;
    if (status === 400) {
      res.status(400).json({ ok: false, error: 'bad_request', description: 'Malformed request body.' });
      return;
    }
    if (status === 413) {
      // On the small-JSON endpoints a 413 is an oversized request body,
      // not a file - label it accordingly (the generic mapping below is
      // for the raw /text + /file upload paths).
      if (req.path === '/connect' || req.path === '/refresh') {
        res.status(413).json({
          ok: false,
          error: 'request_limit_exceeded',
          description: 'The JSON request body exceeds this endpoint\u2019s size limit.',
        });
        return;
      }
      res.status(413).json({
        ok: false,
        error: 'file_too_large',
        description: 'The request exceeds the server size limit.',
        max_file_size: config.maxFileSize,
      });
      return;
    }
    res.status(500).json({ ok: false, error: 'internal', description: 'Internal server error.' });
  });

  return app;
}

export async function fetchBotUsername(): Promise<string | null> {
  try {
    const me = await getMe();
    return me.username || null;
  } catch (err) {
    console.error('[startup] getMe failed:', (err as Error).message);
    return null;
  }
}
