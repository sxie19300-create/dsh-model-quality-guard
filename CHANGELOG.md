# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added — V0.3 (L0 rework, proxy track, token audit)

- **Six-dimension reasoning grouping** (`routeKey + thinking + contextBucket + phase + source +
  measurementVersion`) with separate usage/proxy baselines; truncation keeps the original four
  dimensions. Per-group sample cap 64, global group cap 128.
- **Four-class verdicts** (`ANOMALOUS` / `NORMAL` / `INCONCLUSIVE` / `UNAVAILABLE`): insufficient
  samples, incomplete windows, below-floor baselines, expired data, unavailable sources and config
  diagnostics are never reported as `NORMAL`.
- **Truncation triage**: configured cap (explicit `maxTokens` *and* output reached it) vs anomalous
  truncation vs unattributed. Only anomalous truncations count toward the signal; `maxTokens` alone
  is not evidence.
- **Baseline promotion gate**: samples observed while `SUSPECT`/`DEGRADED`/`RECOVERING` keep feeding
  the recent window but never promote into the healthy baseline; anomalous-window hits are excluded
  permanently; promotion resumes after recovery verification.
- **Real recovery wiring**: the state machine persists the triggering rule/group/source/version and
  the scheduler injects `l0SignalCleared` only from real L1 rounds; an L1-only `SUSPECT` recovers on
  two consecutive passes without fabricating the flag.
- **Startup config validation** for usage and proxy rules (window/hits/cap/ratio/lookback); an invalid
  detector config is refused and reported as `INVALID_CONFIG` instead of running with bad thresholds.
- **Opt-in proxy track** (`reasoningProxyEnabled`, default `false`): bounded, synchronous UTF-8 byte
  counting of visible thinking text when trusted usage lacks a reasoning field; incomplete/unknown
  streams are `unavailable` (never `0`). Startup buffering strips thinking bodies before caching.
- **Token audit merge**: top-level usage is authoritative; the last in-stream snapshot only fills a
  missing `reasoningTokens` when the two share the same accounting scope. Explicit `0` is preserved;
  conflicts keep the confirmable accounting fields plus a `USAGE_SCOPE_CONFLICT` diagnosis and are
  excluded as reasoning samples; stream snapshots stay last-wins (never summed). Proxy never enters
  the token audit.
- **Per-route capability status** in both `/mqg status` and `mqg_status`: `not-observed` /
  `available` / `missing` / `disabled` for usage reasoning, proxy and provider request IDs, replacing
  hard-coded capability strings.

### Changed

- `SUSPECT → HEALTHY` now distinguishes “L0 signal pending” from “L1-only failure”, and recovery
  streaks restart from the signal instead of reusing pre-signal passes.

## [0.2.0] — 2026-12-10

First public release. Implements the full MQG V1 scope.

### Packaging

- `CONTRIBUTING.md`, a bug-report issue form, a pull-request checklist, `.editorconfig` and
  `.nvmrc`, so changes to `src/` keep the privacy and `lib/` freshness rules visible.

### Fixed

- **POSIX file permissions are enforced, not only applied at creation.** `appendFile`'s `mode`
  only takes effect when the file is created, so a store file that already existed with looser
  permissions (0644) silently stayed world-readable. `JsonlFile.open()` now tightens it to `0o600`
  on every open, which is what `SECURITY.md` already promised.
- README badge now states Node.js ≥ 24, matching `engines.node` and the install section.

### Added

- **L0 passive observation** (zero extra requests): per-attempt usage folding with `seq`
  idempotency, last-wins extraction from persisted streams, normalized consistency checks,
  and an honest `RAW_USAGE_UNAVAILABLE` marker.
- **Tool trajectory and loop detection**: pair matching by call id, bounded per-session
  history, four static loop rules, three exclusion classes, and explicit
  `unavailable` markers where the host provides no signal.
- **L0 model signal**: reasoning-ratio rules over a 20-sample baseline plus a truncation
  rule that distinguishes configuration caps from model behaviour.
- **Capability state machine**: `UNKNOWN → HEALTHY → SUSPECT → DEGRADED → RECOVERING` with
  30-day baseline expiry, pending-L2 expiry, preserved degraded evidence for retired routes,
  and replay from the durable log.
- **Joint budget ledger**: whole-round worst-case reservation, per-attempt idempotent
  settlement, conservative holds for unknown outcomes, day/month windows, and a strict deny
  ordering that refuses to proceed when a cost or allowance is unknown.
- **High-risk gate**: four risk families plus three fail-closed extras, denial ids with
  redacted previews, and a five-minute single-consumption authorization consumed only inside
  the synchronous final guard.
- **Synthetic probes**: six question types from a deterministic PRNG, a pure scoring
  function that never executes generated content, exact McNemar statistics, and the
  three-layer confirmation rule.
- **Real provider transport and round scheduling**: reads only `text-delta`, `finish` and
  `usage`; timeout with abort; input caps enforced before dispatch; `/mqg check [1|2|3]`.
- **Built-in price table** so the cost gate needs no manual lookup, with peak-window
  worst-case reservation and an explicit FX rate.
- **Channel-audit advice** limited to four exchangeable fields, with the missing
  counterpart reported honestly.

### Changed

- Probe route defaults are intentionally empty: a route is deployment-specific, so the
  plugin refuses with `ROUTE_NOT_CONFIGURED` instead of guessing.
- `comparabilityOf` reports `ROUTE_MISSING` rather than treating two blank routes as
  comparable.

### Security

- No prompts, answers, reasoning, tool bodies, free-text errors, or credentials are written.
- All identifiers are truncated HMAC digests; the key lives in one place.
- Test fixtures generate fake credentials at runtime so secret scanners do not fire.
