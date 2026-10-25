'use strict';

const SAMPLE_SIZE = 8192;

/**
 * Heuristic binary-content detection for piped data the user is about to
 * send as text: NUL bytes, invalid UTF-8 or a high ratio of control chars.
 */
function inspect(buf) {
  let sample = buf.length > SAMPLE_SIZE ? buf.slice(0, SAMPLE_SIZE) : buf;
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return { binary: true, reason: 'contains NUL bytes' };
  }
  if (sample.length < buf.length) {
    // A multi-byte char split at the sample edge must not read as invalid
    // UTF-8 (Cyrillic files would trip the binary warning ~50% of the
    // time): strip the trailing incomplete sequence before decoding.
    let back = 0;
    while (back < 3 && sample.length - 1 - back >= 0 && (sample[sample.length - 1 - back] & 0xc0) === 0x80) {
      back++;
    }
    const leadIdx = sample.length - 1 - back;
    if (leadIdx >= 0) {
      const lead = sample[leadIdx];
      if (lead >= 0xc2 && lead <= 0xf4) {
        const need = lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3;
        if (back < need) sample = sample.slice(0, leadIdx);
      }
      // A byte that is not a lead byte here means the invalid sequence is
      // fully inside the sample - keep it so real invalid UTF-8 is caught.
    }
  }
  const text = sample.toString('utf8');
  if (text.indexOf('\uFFFD') !== -1) {
    // A literal U+FFFD in the bytes (EF BF BD) is VALID UTF-8 - text that was
    // mangled by an earlier conversion should not be flagged as binary. Only
    // replacement chars the decoder produced for broken sequences count.
    let literal = 0;
    for (let i = 0; i + 2 < sample.length; i++) {
      if (sample[i] === 0xef && sample[i + 1] === 0xbf && sample[i + 2] === 0xbd) literal++;
    }
    let decoded = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 0xfffd) decoded++;
    }
    if (decoded > literal) return { binary: true, reason: 'is not valid UTF-8' };
  }
  let control = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) control++;
  }
  if (text.length && control / text.length > 0.05) {
    return { binary: true, reason: 'contains many control characters' };
  }
  return { binary: false, reason: '' };
}

// One-line escaped preview of the first `limit` bytes.
function preview(buf, limit) {
  const n = Math.min(buf.length, limit === undefined ? 64 : limit);
  let text = buf.slice(0, n).toString('utf8');
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 32 || code === 127) out += '\\x' + code.toString(16).padStart(2, '0');
    else out += ch;
  }
  if (buf.length > n) out += '...';
  return out;
}

module.exports = { inspect: inspect, preview: preview };
