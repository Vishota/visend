# Changelog

All notable changes to visend are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning is
semver. Releases are tag-driven; see README (Development) for the pipeline.

## [Unreleased]

### Fixed

- bash: `visend forget` now wipes the whole token pair - the server refresh
  token used to survive the wipe in the config file (node/powershell were
  already correct).
- node: `visend forget` no longer reports success when the config file could
  not be deleted (e.g. held open by an antivirus on Windows); only a missing
  file is treated as "already gone".
- release pipeline: the GitHub Release job downloaded an artifact under a
  double-v name (`release-vv1.0.0`) and `gh release upload` was given
  directories - both failed on the first real tag run.
- release pipeline: removed the duplicate top-level `permissions` block
  (invalid YAML); publishing jobs escalate explicitly.
- release pipeline: gh-pages publishing no longer commits the downloaded
  artifact tree to the public site; checksums.txt is now GPG-signed and
  attached to the release; docker images get a bare version tag (no `v`)
  and `latest` only for stable (non-prerelease) tags.
- server: refresh-token revocations (POST /logout and theft detection) now
  persist across restarts via `REVOCATION_FILE` (default
  `/app/data/revoked-users.json`, docker volume in compose).
- server: a body-parser 413 on the small JSON endpoints (`/connect`,
  `/refresh`) is reported as `request_limit_exceeded`, not the misleading
  `file_too_large`; a Telegram-side 413 now carries `max_file_size`.
- server: `sendDocument` timeout lowered to 170 s so the server's structured
  error wins the race against the CLI's 180 s client timeout; all Telegram
  calls map aborts to clean timeouts and retry once on transient network
  failures; the polling loop awaits code delivery before acking updates.
- server: garbage `PORT`/TTL env values refuse to start (fail-closed) with
  clear messages; responses carry `X-Content-Type-Options: nosniff`; a
  rejected concurrency slot no longer consumes a per-user rate stamp;
  docker healthcheck follows `PORT`; `start-period` raised to 30 s;
  `init: true` in compose; `.dockerignore` excludes `secrets/` and `data/`.
- node: HTTP requests have an overall deadline (a slow-dripping response can
  no longer hang the CLI forever) and multipart writes honor backpressure.
- node: `visend server set` validates URLs properly (rejects credentials,
  query strings, fragments and empty path segments that would break every
  later request).
- node: `--force-as-text` truncation no longer splits surrogate pairs
  (no mangled U+FFFD at the end of a cut emoji).
- node: a literal U+FFFD character in valid UTF-8 input is no longer flagged
  as binary; the 64 MB stdin cap message mentions Telegram's real 50 MB
  limit; config loading tolerates a UTF-8 BOM and auto-tightens world-readable
  config files; config saves retry once on Windows AV lock flakiness.
- node: setup network failures (ECONNRESET, TLS) print a clean error instead
  of a stack trace; a working `/status` with a failing `/config` no longer
  disables the shared-server setup option; `server reset` detects the no-op
  before asking for confirmation.
- node/bash/powershell: `visend text ""` (empty argument) is an explicit
  error instead of silently sending stdin; `-v` and `-V` both print the
  version; powershell maps `code_burned` / `not_allowed` / `rate_limited`
  connect errors like the other implementations and rejects `--name <flag>`
  mistakes; powershell prompts fail with an actionable hint on console-less
  sessions.
- bash: `settings` masks tokens fully (was first4...last4); server-mode
  network failures report "network error"; multipart filenames strip CR/LF;
  the 4096-character count and cut now match Telegram's UTF-16 counting
  (emoji counted as 2, cuts never split a pair).

### Added

- `.github/workflows/ci.yml`: the full lint/test matrix (node 10/12/16/24,
  server integration, bash e2e, PowerShell 5.1 e2e) now runs on every push
  and pull request, not only at release time.
- npm publishes with provenance; the release build asserts the version
  matches across all five places it lives (two package.jsons, bash,
  powershell, server /status).
- `CHANGELOG.md` (this file).

## [1.0.0] - initial release

First tagged release: three interchangeable CLIs (node, bash, powershell)
with direct-bot and shared-server modes, a self-hosted TS proxy server with
docker packaging, and tag-driven release pipeline (npm, GitHub Releases,
apt/apk repositories on gh-pages, AUR, ghcr image).
