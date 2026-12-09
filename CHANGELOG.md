# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
