# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] — 2026-12-10

V0.3 rework of the passive signal, the recovery/state-machine wiring, token-audit completeness,
per-route capability reporting, and the first real-host active-probe closure (L1).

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

### Fixed

- **Probe audit records are flushed immediately on completion.** `probe-round` and
  `probe-outcome` were queued for the bounded drain loop but never woke it, so they could stay in
  memory until the next `session/event` or plugin dispose (a crash in between would lose them).
  Both enqueue points in `/mqg check` now call `scheduleDrain()`, and
  `tests/probe-audit-drain.test.ts` asserts both records reach `audit.jsonl` without any later
  session event, `/mqg status` call or dispose.

### Verification — real host (V0.3.0)

Verified on DSH `0.2.2-rc.5` in an isolated temporary profile (headless bundle; the desktop profile
and the main worktree were never modified or reloaded):

- **Passive collection on both route families** — a subscription Go route (`openai-completions`)
  and the official account route (`anthropic-messages`), including at least one complete thinking
  stream per route; the opt-in proxy track observed non-zero UTF-8 byte counts
  (`proxy=1, proxyZero=0`).
- **Privacy** — 1,188 real thinking-body fragments / **28,878 bytes** compared against all MQG
  surfaces (three JSONL files, both status surfaces): **0 leaked windows**. Proxy bytes never
  entered the token audit or the budget ledger.
- **Gate** — 16/16 assertions against the real `ToolExecutionPipeline`, plus real-host interception
  of two dangerous `pwsh` calls (`SHELL_UNKNOWN_VERB`, `SHELL_RECURSIVE_DELETE`) with no side
  effects.
- **One authorized real `/mqg check 1`** — actual outbound **Go = 2, official = 0** (no retries, no
  route fallback): L1 **PASS** (2/2), state `UNKNOWN → HEALTHY (L1_PASS_BASELINE)`, budget reserved
  2 attempt slots and settled both with conservative `unknown` holds, and no thinking text appeared
  in the three MQG JSONL files or the status output.
- **Probe audit flush** — regression test proves `probe-round`/`probe-outcome` are durable without
  any later session event (see Fixed).

### Not verified on the real host (V0.3.0)

- **Phase 6B — `/mqg check 2` paired confirmation (6 Go + 6 official) was not run.** There was no
  effective same-name model pair (Go `deepseek-v4.1-flash` vs official `deepseek-flash` →
  `MODEL_MISMATCH`; the candidate `deepseek-v4-pro` is not declared in the effective Go profile and
  its account-side availability cannot be confirmed offline), the same-day routine budget was
  already at 2/12 so an L2 reservation of 12 attempts would be denied, and no route was in
  `SUSPECT` with a pending L2.
- **Real `reasoningTokens`** — the current host adapters do not expose the field (29/29 real usage
  records were `REASONING_ABSENT`); covered by synthetic tests only.
- **Real `max-tokens` truncation** — no real attempt finished with `max-tokens` (only `stop` and
  `tool-calls`); the truncation triage is covered by synthetic tests only.
- **Interactive hot reload (HMR)** — the headless surface used for acceptance disables the HMR row
  and has no interactive reload entry; left for a web-surface manual check.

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
