'use strict';

const http = require('http');
const https = require('https');

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

// Hard ceiling on the WHOLE request (connect + upload + response). The idle
// socket timeout covers stalls, but a server dribbling one byte every few
// seconds would otherwise reset the idle timer forever and hang the CLI.
function totalDeadlineMs(timeoutMs) {
  return Math.max((timeoutMs || 0) + 60000, 120000);
}

/**
 * Promise-based request on top of node core http/https modules.
 *
 * opts: {
 *   method    string
 *   headers   object
 *   body      Buffer | string
 *   parts     Buffer[]  written sequentially instead of one concat'ed body
 *                      (halves the memory peak for large multipart uploads)
 *   timeoutMs number  idle socket timeout (uploads/long polls keep the
 *                     connection alive, so this must not be an overall cap)
 * }
 * Resolves { status, headers, body: Buffer }.
 */
function request(target, opts) {
  opts = opts || {};
  const deadline = Date.now() + totalDeadlineMs(opts.timeoutMs);
  return new Promise(function (resolve, reject) {
    let u;
    try {
      u = new URL(target);
    } catch (err) {
      // The URL may embed the bot token (/bot<token>/...) - never echo it.
      reject(new Error('Invalid URL: ' + target.replace(/\/bot[^/]+/g, '/bot***')));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = Object.assign({}, opts.headers);
    let body = opts.body;
    if (body && !Buffer.isBuffer(body)) body = Buffer.from(body);
    if (opts.parts && body) {
      reject(new Error('opts.body and opts.parts are mutually exclusive'));
      return;
    }
    let length;
    if (opts.parts) {
      length = 0;
      for (let i = 0; i < opts.parts.length; i++) length += opts.parts[i].length;
    } else if (body) {
      length = body.length;
    }
    if (length !== undefined && headers['Content-Length'] === undefined) {
      headers['Content-Length'] = length;
    }
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: opts.method || 'GET',
        headers: headers,
      },
      function (res) {
        const chunks = [];
        let size = 0;
        let aborted = false;
        res.on('data', function (c) {
          size += c.length;
          if (size > MAX_RESPONSE_BYTES && !aborted) {
            aborted = true;
            res.destroy(new Error('Response exceeds ' + MAX_RESPONSE_BYTES + ' bytes'));
            return;
          }
          if (Date.now() > deadline && !aborted) {
            aborted = true;
            res.destroy(new Error('Request exceeded the overall time limit (' + Math.round(totalDeadlineMs(opts.timeoutMs) / 1000) + ' s)'));
            return;
          }
          chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', function () {
          if (aborted) return;
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
        });
      }
    );
    req.on('error', reject);
    if (opts.timeoutMs) {
      req.setTimeout(opts.timeoutMs, function () {
        req.destroy(new Error('Request timed out after ' + opts.timeoutMs + ' ms'));
      });
    }
    // Honor write backpressure: waiting for 'drain' is what actually caps
    // the in-memory peak for large uploads (the parts array alone would
    // otherwise all be queued into the socket write buffer at once).
    (async function () {
      if (opts.parts) {
        for (let i = 0; i < opts.parts.length; i++) {
          if (!req.write(opts.parts[i])) {
            await new Promise(function (r) { req.once('drain', r); });
          }
        }
      } else if (body) {
        if (!req.write(body)) {
          await new Promise(function (r) { req.once('drain', r); });
        }
      }
      req.end();
    })().catch(reject);
  });
}

function parseJsonBody(res) {
  let text;
  try {
    text = res.body.toString('utf8');
    return JSON.parse(text);
  } catch (err) {
    const snippet = (text || '').slice(0, 200).replace(/\s+/g, ' ');
    const e = new Error(
      'Expected JSON response, got HTTP ' + res.status + (snippet ? ': ' + snippet : ' (empty body)')
    );
    e.status = res.status;
    throw e;
  }
}

module.exports = { request: request, parseJsonBody: parseJsonBody };
