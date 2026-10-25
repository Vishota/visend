'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { VisendError } = require('./errors');

const DEFAULT_SERVER_URL = 'https://visend.vishota.com';

// Keys of config.json. Shared with the bash and powershell implementations.
const KEYS = ['mode', 'bot_token', 'user_id', 'server_url', 'server_token', 'server_refresh_token'];

function configDir() {
  return path.join(os.homedir(), '.config', 'visend');
}

function configPath() {
  return path.join(configDir(), 'config.json');
}

function load() {
  let raw;
  try {
    raw = fs.readFileSync(configPath(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new VisendError('Cannot read ' + configPath() + ': ' + err.message);
  }
  // A UTF-8 BOM (e.g. from a legacy Notepad edit) would break JSON.parse.
  raw = raw.replace(/^\uFEFF/, '');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new VisendError(
      'Settings file is corrupted (' + configPath() + '). ' +
      'Fix it manually or remove it, then run `visend setup` again.'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VisendError(
      'Settings file is corrupted (' + configPath() + '): expected a JSON object. ' +
      'Fix it manually or remove it, then run `visend setup` again.'
    );
  }
  const cfg = {};
  for (let i = 0; i < KEYS.length; i++) {
    const key = KEYS[i];
    if (Object.prototype.hasOwnProperty.call(parsed, key) && parsed[key] !== null && parsed[key] !== '') {
      cfg[key] = parsed[key];
    }
  }
  if (cfg.mode && cfg.mode !== 'bot' && cfg.mode !== 'server') delete cfg.mode;
  // A hand-edited or restored config may be world-readable; tighten it.
  if (process.platform !== 'win32') {
    try {
      const st = fs.statSync(configPath());
      if (st.mode & 0o077) {
        process.stderr.write(
          'Warning: ' + configPath() + ' was readable by other users; permissions tightened to 0600.\n'
        );
        try { fs.chmodSync(configPath(), 0o600); } catch (e) { /* best effort */ }
      }
    } catch (err) { /* unreadable - load() already surfaced the real error */ }
  }
  return cfg;
}

// Restrict permissions to the current user: chmod 600 on POSIX,
// ACL inheritance removal + explicit grant on Windows. Synchronous on
// purpose - it must win the race with the atomic rename in save().
function secure(p, isDir) {
  if (process.platform === 'win32') {
    let user = process.env.USERNAME || '';
    if (process.env.USERDOMAIN) user = process.env.USERDOMAIN + '\\' + user;
    if (!user) {
      process.stderr.write('Warning: could not restrict permissions on ' + p + ' (no USERNAME in the environment)\n');
      return;
    }
    const args = [p, '/inheritance:r', '/grant:r', user + ':' + (isDir ? '(OI)(CI)F' : 'F')];
    try {
      execFileSync('icacls.exe', args, { stdio: 'ignore' });
    } catch (err) {
      process.stderr.write('Warning: could not restrict permissions on ' + p + ' (' + err.message.split('\n')[0] + ')\n');
    }
  } else {
    try {
      fs.chmodSync(p, isDir ? 0o700 : 0o600);
    } catch (err) {
      process.stderr.write(
        'Warning: could not restrict permissions on ' + p + ' (' + err.message + ')\n'
      );
    }
  }
}

// Block for a few ms without spinning the CPU (Atomics.wait on the main
// thread is the only synchronous sleep available on Node 10).
function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (err) { /* no SharedArrayBuffer: skip the delay */ }
}

// renameSync over an existing file can fail transiently on Windows when an
// antivirus/indexer briefly holds the target; one short retry removes the
// most common flakiness.
function renameWithRetry(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
      sleepMs(100);
      fs.renameSync(from, to);
    } else {
      throw err;
    }
  }
}

// Atomic write: temp file in the same directory, then rename over the target.
function save(cfg) {
  const dir = configDir();
  const target = configPath();
  const clean = {};
  for (let i = 0; i < KEYS.length; i++) {
    const key = KEYS[i];
    if (cfg[key] !== undefined && cfg[key] !== null && cfg[key] !== '') clean[key] = cfg[key];
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    if (err.code !== 'EEXIST') throw new VisendError('Cannot create ' + dir + ': ' + err.message);
  }
  secure(dir, true);
  if (Object.keys(clean).length === 0) {
    // This is the `forget` path: only "already gone" may be swallowed. A
    // held-open file (antivirus/indexer on Windows) must surface, or the
    // user believes the token was deleted while it is still on disk.
    try {
      fs.unlinkSync(target);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new VisendError(
          'Cannot delete ' + target + ': ' + err.message +
          ' - remove the file manually to finish forgetting.'
        );
      }
    }
    return;
  }
  const tmp = path.join(dir, '.config-' + crypto.randomBytes(4).toString('hex') + '.tmp');
  try {
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
    renameWithRetry(tmp, target);
  } catch (err) {
    // Never leave a token-bearing temp file behind on a failed save.
    try { fs.unlinkSync(tmp); } catch (e) { /* already gone */ }
    throw new VisendError('Cannot save settings to ' + target + ': ' + err.message);
  }
  secure(target, false);
  // Sweep leftovers from earlier crashed saves (best effort).
  try {
    const stale = fs.readdirSync(dir).filter(function (f) {
      return f.indexOf('.config-') === 0 && f.slice(-4) === '.tmp';
    });
    for (let i = 0; i < stale.length; i++) {
      try { fs.unlinkSync(path.join(dir, stale[i])); } catch (e) { /* race with a parallel save */ }
    }
  } catch (err) { /* directory unreadable - nothing to sweep */ }
}

function effectiveServerUrl(cfg) {
  return (cfg && cfg.server_url) || DEFAULT_SERVER_URL;
}

module.exports = {
  DEFAULT_SERVER_URL: DEFAULT_SERVER_URL,
  configDir: configDir,
  configPath: configPath,
  load: load,
  save: save,
  effectiveServerUrl: effectiveServerUrl,
};
