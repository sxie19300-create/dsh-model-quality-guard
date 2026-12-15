# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.2] — 2026-12-15

Automatic bounded retention for the plugin's on-disk data and in-memory budget history. Validated with
offline tests and local microbenchmarks; no new real-host active probe was run for this release.

### Added

- **Retention module (`src/retention.ts`).** `telemetry.jsonl` is capped by age and by byte size (newest
  suffix); `audit.jsonl` caps non-budget records by age/size while retaining `budget-*` records for at least
  40 days and giving them priority over the soft byte cap (reporting `overCap` when safety wins);
  `state.jsonl` is compacted to `meta`/`store`, the latest snapshot per route, and only fallback transitions
  still needed for replay. Corrupt or unfinished files are skipped, never rewritten.
- **Scheduled maintenance.** Runs immediately after store load and then every
  `retentionIntervalMinutes` (default 60); the timer is `unref`ed and cleared on `dispose`. The last
  report is exposed in `/mqg status` under `retention` and is kept in memory only (it is not appended to
  `audit.jsonl`, so maintenance itself cannot grow the logs).
- **New configuration:** `retentionDays` (default 30, 1–3650), `retentionIntervalMinutes` (default 60,
  1–10080), `telemetryMaxBytes` (default 8 MiB, 64 KiB–1 GiB), `auditMaxBytes` (default 8 MiB, soft cap
  for non-budget audit records, 64 KiB–1 GiB). `cordis.patch.yml` documents all four.
- **`BudgetLedger.reload()`**: after an audit rewrite, rebuild the in-memory reservation snapshot inside
  the JsonlFile serialization chain/file lock, releasing old reservation history from memory. Store status
  counts are re-synchronized after compaction.

### Fixed

- **Startup readiness race.** `#stateMachine` is published in the same synchronous block as Observer/
  Trajectory creation, after startup retention and TTL work; status no longer reports `qualityReady` while
  events are still being buffered during initial compaction.

### Tests

- `tests/retention.test.ts` adds 11 offline tests covering defaults/clamping, telemetry age/size caps,
  audit budget priority and `overCap`, state replay compaction, 30-cycle bounded-growth stress, corrupt/
  incomplete skip protection, ledger reload memory release, and QualityGuard startup/timer/dispose.
- Full suite: **388 tests / 388 pass / 0 fail** (Node v24.20.0, Windows).
- This release supersedes the 0.3.1 known-limit note about `compactJsonl` not being scheduled: retention
  now runs automatically. Active `DEGRADED`/`RECOVERING` state snapshots are preserved; only historical
  duplicates/records are pruned. Budget records can still exceed the audit soft cap when necessary for
  accounting safety, but remain bounded by the 40-day minimum retention window.

## [0.3.1] — 2026-12-15

Correctness, safety, and hot-path efficiency follow-up. All checks below were validated with
offline tests and local microbenchmarks; no new real-host active probe was run for this release.

### Fixed

- **L3 recovery was unreachable.** Scheduler now passes `verdict: 'PASS'` with `recoveryMet: true`, so
  `DEGRADED → RECOVERING → HEALTHY` works through the real `checkLevel` path instead of staying stuck.
- **Budget safety on exceptions.** Only failures before network dispatch may release held slots.
  Exceptions after dispatch starts keep held/unknown slots; successful rounds release unused slots.
  A `settle()` result of `ok:false` now aborts state/audit submission, and state `flush()` is awaited.
- **Gate fail-open fixed.** A gate classification error now propagates (fail-closed) and downstream
  `next()` is outside the catch, so a downstream error is never retried by calling `next()` twice.
- **Gate bypasses closed.** `git -C/-c/--git-dir/--no-pager` and `npm/pnpm/yarn/bun` global options are
  resolved before classifying the subcommand; attached/combined inline-eval switches such as
  `node -e"…"`, `node -pe`, `python -c"…"`, `bun -e"…"` are fail-closed.
- **Raw provider request IDs leaked.** `requestId` from failed attempts and `turn/end` is HMAC-
  pseudonymized before entering telemetry or audit records.
- **Tail repair no longer bricks state/budget.** A fragment paired with its matching `tail-repair`
  sha256 record is treated as repaired evidence, not mid-file corruption. A newline-terminated bad
  last line is now reported as corruption; only an unfinished (no-newline) tail is ignored.
- **Trajectory seq idempotency.** Repeated `seq` events produce no duplicate tool records or
  fabricated `CALL_ABANDONED` entries.
- **Model-signal correctness.** Truncation requires a full recent window before emitting
  `ANOMALOUS`/`CONFIG_DIAGNOSIS`; all anomalous hits in the window lose baseline eligibility, not
  just the first five IDs shown in evidence.
- **Startup/dispose race.** Observer/Trajectory switch online only after state machine and budget
  load; a `dispose()` during open flushes the buffered replay and stops accepting later events.
- **TTL wiring.** 30-day baseline expiry and 48-hour pending-L2 expiry run at startup and at check
  entry; expired baselines/pending items are no longer left indefinitely.
- **Scheduler clock.** Each settlement uses the current clock; `windowShifted` is recorded in audit.

### Changed / Performance

- **Batched JSONL append.** `JsonlFile.appendMany` validates every record, then uses one file lock and
  one `appendFile` per batch (drain batch 128). Local microbenchmark: 200 records take 1.14 ms batched
  vs 213.8 ms one-by-one (median, 3 rounds, Windows/Node 24) — about **187×** faster.
- **Incremental budget replay.** After a full load, `reserve`/`settle`/`releaseRound` read only bytes
  appended since the last snapshot, anchored by a 128-byte prefix check; truncation/replacement falls
  back to full replay. Store-open results are reused by the state machine and ledger.
- **BoundedSet O(1) eviction** (Set insertion order) instead of shifting a 4096-element array per event.
- **Zero-cost inactive gate.** With no DEGRADED route, pre-execute and guard skip workspace resolution,
  classification and HMAC entirely. Local microbenchmark: ~0.00033 ms per inactive call with 1 MiB
  arguments (the pre-fix review baseline measured ~2.31 ms per `evaluateExecution`).

### Known limits (not claimed fixed)

- `compactJsonl`/`quarantineJsonl` are utility functions, not automatically scheduled; telemetry needs
  operator-managed retention and still grows until then. The 30-day value refers to baseline expiry.
- Model-signal duplicate-id suppression is bounded to the current group ring (64 samples); ids evicted
  from that ring can be re-absorbed on replay.
- Mixed usage/proxy tracks currently share the latest four-dimension sample window; SPEC-L0 describes
  filtering by comparability before window slicing, which would change the existing tested behavior.
- No new real-host active probe, interactive hot reload, real reasoningTokens, or real max-tokens
  verification was added in 0.3.1; those remain covered only by synthetic tests unless noted above.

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
