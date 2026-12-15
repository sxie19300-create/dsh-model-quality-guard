# dsh-model-quality-guard

> **Not affiliated with DeepSeek.** This is an independent community plugin for DeepSeek Harness (DSH).
> DeepSeek and DeepSeek Harness are names of their respective owners; this project claims no trademark rights over them.

Passive, zero-extra-network quality monitoring for DeepSeek Harness — it catches silent model degradation from signals your agent already produces.

[![version](https://img.shields.io/badge/version-0.3.2-blue.svg)](package.json)
[![license](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![tests](https://img.shields.io/badge/tests-388%20passing-brightgreen.svg)](#status--roadmap)
[![node](https://img.shields.io/badge/node-%3E%3D24-informational.svg)](#install)
[![CI](https://github.com/sxie19300-create/dsh-model-quality-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/sxie19300-create/dsh-model-quality-guard/actions/workflows/ci.yml)

`dsh-model-quality-guard` (MQG) is a native Cordis plugin for **DeepSeek Harness (DSH) 0.2.2-rc.5**.
It watches what the host already emits — attempt usage, tool calls, turns — and turns it into an
append-only, redacted audit trail plus a capability state machine. It never calls a model on its own.

## Why

Long-running agents fail quietly. A provider reroutes to a weaker model, a reasoning channel stops
being populated, an endpoint starts truncating — and the run keeps going, producing plausible output
against a model that is no longer the one you chose. MQG assumes that this shows up in numbers the
harness already has: token-bucket ratios, finish reasons, repeated failing tool calls, schema-invalid
arguments. It records those passively, scores them per route (`provider × model × reasoning effort`),
and only marks a route `DEGRADED` when evidence crosses explicit, auditable thresholds. Once a route
is degraded, a fail-closed gate can demand a one-shot human authorization before high-risk tools run.

## What it does

| Step | Capability | Code |
| --- | --- | --- |
| 1 | Passive observation of attempt usage from `session/event`; redacted JSONL telemetry; `/mqg status` and the read-only `mqg_status` tool | `src/observe.ts`, `src/state.ts`, `src/redact.ts`, `src/index.ts` |
| L0 | Model-quality signal: six-dimension grouping (route/thinking/context/phase + source/measurementVersion), four-class verdicts (`ANOMALOUS`/`NORMAL`/`INCONCLUSIVE`/`UNAVAILABLE`), truncation triage (configured cap / anomalous / unattributed), baseline promotion freeze, and dual usage/proxy tracks (proxy is opt-in, bounded UTF-8 counting only) | `src/modelsignal.ts`, `src/observe.ts` |
| 2 | Coding tool trajectory: `tool/call` → `tool/result` pairing, family/mutating/args digest/target digest, `CALL_ABANDONED`, 6 loop signals in 4 rule families + 3 exclusions + capability-gap reporting | `src/trajectory.ts` |
| 3 | Capability state machine (`UNKNOWN`/`HEALTHY`/`SUSPECT`/`DEGRADED`/`RECOVERING`) with replay from `state.jsonl`, and a joint budget ledger (reserve → execute → settle) in `audit.jsonl` | `src/statemachine.ts`, `src/ledger.ts` |
| 4 | Degraded-only high-risk gate: fail-closed tool classification, one-shot authorization, denial identity the model can see | `src/gate.ts` |
| 5 | Synthetic probe bank, deterministic scoring, exact McNemar paired statistics | `src/probe.ts`, `docs/PROBE-BANK.md` |
| 6 | Real provider transport and round scheduling: `/mqg check [1\|2\|3]`, worst-case cost reservation from a built-in price table, strict deny ordering | `src/transport.ts`, `src/scheduler.ts`, `src/pricing.ts` |
| 7 | Channel-audit advice after `DEGRADED` — local advice only, four exchangeable fields, no auto-start | `src/channel-audit.ts` |

Two layers, deliberately separated:

- **Observation is zero-network.** Nothing on the `session/event` path calls a model or opens a
  socket; `src/observe.ts`, `src/trajectory.ts`, `src/modelsignal.ts` are pure computation.
- **Active probing is off by default and explicit.** `/mqg check` is the only path that calls
  `ctx.llm.stream`, it requires `activeAuditEnabled: true` plus declared budget facts, and without
  them it refuses with a reason instead of guessing.

## Privacy & safety

- **Zero extra network for the observation surface.** The passive path makes no model calls and
  sends no requests; prompts are never synthesized or replayed. Only `/mqg check` reaches the model
  service, and only when you have enabled it and declared the budget facts it needs.
- **HMAC-SHA256 pseudonymization, not redaction-by-filter.** Route keys are 16 hex chars; tool
  arguments and targets are 12-hex digests keyed by a per-store random `hashKey` (`src/redact.ts`).
- **Whitelist projection only.** Prompt text, reasoning text, tool-argument bodies and free-text
  error messages are never written. Records carry literal provider/model names, structured error
  codes and digests — nothing else.
- **Proxy counting without the text (V0.3, opt-in).** With `reasoningProxyEnabled: true` the plugin
  may count the **UTF-8 byte length** of visible thinking fragments when trusted usage lacks a
  reasoning field. The count is computed synchronously inside one event handler; text is never
  stored, cached, summarized, hashed or emitted, and the startup buffer strips thinking bodies
  before caching events. Incomplete/unknown streams report `unavailable`, never `0`.
- **Bounded, append-only storage.** JSONL files are created `0600` in a `0700` directory, written
  through a cross-process lock with tail-line repair; queues, windows and session maps are bounded.
- **The gate is DEGRADED-only and opt-in by evidence.** It stays out of the way unless the route is
  degraded; classification is fail-closed; authorization is single-use, expires in 5 minutes, and
  lives in memory only. `/mqg unlock` refuses unless `unlockOperatorVerified: true` is configured,
  and the status output always labels the operator `unverified`.

Full statement: [`SECURITY.md`](SECURITY.md).

## Install

Requires Node.js ≥ 24 (the host itself requires ≥ 24.9; this tree was verified on Node v24.20.0)
and pnpm.

```bash
pnpm install
pnpm run build      # tsc -p tsconfig.json → lib/
```

`lib/` must exist before the host loads the plugin. Then pick one loading path:

1. **Plugin manager** — install or link this package through the DSH plugin manager.
   `package.json` already declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`, so the
   loader entry is inserted for you.
2. **Profile patch** — merge [`cordis.patch.yml`](cordis.patch.yml) into the profile's
   `cordis.patch.yml` by hand.

## Configuration

Parsed by hand in `src/index.ts` (no schema dependency); invalid values fall back to the defaults
below and numeric values are clamped to their range.

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | `false` disables the store and event listeners (commands/tools stay registered) |
| `storeDir` | `''` | `''` → `$DSH_HOME/model-quality-guard` (`$DSH_HOME` defaults to `~/.dsh`) |
| `activeAuditEnabled` | `false` | Reserved for active audits; reported in status |
| `maxRoutineRequestsPerDay` | `12` | Daily routine round budget (0–1000) |
| `maxProbeInputTokens` | `1500` | Per-probe input cap (64–200000) |
| `maxProbeOutputTokens` | `512` | Per-probe output cap (16–64000) |
| `maxOfficialCostPerDayUSD` | `0.05` | Official-route daily cost ceiling (0–1000) |
| `maxOfficialCostPerMonthUSD` | `1.00` | Official-route monthly cost ceiling (0–10000) |
| `maxGoAuditAllowancePercent` | `1` | Max share of the Go subscription allowance an audit may consume (0–100) |
| `minRemainingGoAllowancePercent` | `20` | Refuse audits below this remaining allowance (0–100) |
| `allowExtraUsage` | `false` | Allow spending beyond the routine budget |
| `allowPaidFallback` | `false` | Allow falling back to paid official routes |
| `unlockOperatorVerified` | `false` | Required for `/mqg unlock` to grant anything |
| `reasoningProxyEnabled` | `false` | Opt-in proxy track: bounded UTF-8 byte counting of visible thinking text; never stores text |
| `retentionDays` | `30` | Max age for telemetry and non-budget audit records (1–3650 days); budget records are kept for at least 40 days |
| `retentionIntervalMinutes` | `60` | Periodic bounded-retention maintenance interval (1–10080 minutes) |
| `telemetryMaxBytes` | `8388608` | Hard byte cap for `telemetry.jsonl`; the newest records are kept |
| `auditMaxBytes` | `8388608` | Soft cap for non-budget audit records; budget-critical records take priority |
| `officialInputUSDPerMTok` | `0` | `0` → use the built-in price table |
| `officialOutputUSDPerMTok` | `0` | `0` → use the built-in price table |
| `cnyPerUsd` | `7.2` | FX rate used only to convert the built-in CNY prices |
| `officialPriceWindow` | `peak` | `peak` (worst case) or `off-peak` |
| `goRoundAllowancePercent` | `0` | **You must declare it** — no Go allowance API exists; `0` refuses real audits |

### Pricing is built in

`src/pricing.ts` carries a dated price table, so you never have to look prices up:

| Official (CNY / 1M tokens) | Cache-hit input | Cache-miss input | Output |
| --- | --- | --- | --- |
| `deepseek-flash` off-peak / peak | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| `deepseek-v4-pro` off-peak / peak | 0.15 / 0.30 | 4.5 / 9.0 | 13.5 / 27.0 |

Reservations always take the **worst** reading (cache-miss input + output, peak window),
converted with `cnyPerUsd`. At the 1500/512 probe caps that is **$0.0228 for one L2 round**
and **$0.0455 for one L3 round** on the Pro pair — both under the $0.05 daily ceiling,
so active audits run without any manual price entry. Models missing from the table are
refused rather than guessed.

## Usage

```
/mqg                 # same as /mqg status
/mqg status          # store, routes, capability states, budget, gate, loop rules, signals
/mqg unlock <id>     # one-shot, 5-minute authorization for a pending high-risk denial
```

`mqg_status` exposes the same summary as a read-only JSON tool for the model; it triggers no
scheduling, network, authorization or state change.

Everything lands under `storeDir`, append-only:

| File | Contents |
| --- | --- |
| `telemetry.jsonl` | Redacted `usage` records and `tool` records |
| `audit.jsonl` | Error/abort attribution, loop signals, rule status, budget ledger |
| `state.jsonl` | `hashKey` bootstrap meta, store version, latest capability snapshot per route (and fallback transitions) |

Automatic bounded retention runs once at startup and then every `retentionIntervalMinutes`. `telemetry.jsonl`
is age- and size-capped (newest suffix; default 30 days / 8 MiB). `audit.jsonl` keeps non-budget records for
30 days within the 8 MiB soft cap, while `budget-*` records are retained for at least 40 days and take
priority over the soft cap so budget safety is never weakened by log pruning. `state.jsonl` is compacted to
`meta`/`store`, the latest snapshot per route and any fallback transition still needed for replay; old
snapshots/transitions do not accumulate. After an audit rewrite the ledger reloads in place, releasing old
reservation history from memory. Corrupt or unfinished files are skipped rather than rewritten. The last
maintenance result is in `/mqg status` under `retention` (memory only; it is not appended as a new log record).

## Status & roadmap

| Area | State |
| --- | --- |
| Step 1 — passive usage observation, redacted telemetry, `/mqg status`, `mqg_status` | ✅ implemented and wired |
| Step 2 — tool trajectory, loop detection, capability gaps | ✅ implemented and wired |
| Step 3 — capability state machine, replay, joint budget ledger | ✅ implemented and wired |
| Step 4 — degraded-only high-risk gate with one-shot authorization | ✅ implemented and wired |
| Step 5 — synthetic probe bank, deterministic scoring, paired statistics | ✅ implemented and wired |
| Step 6 — real provider transport and round scheduling | ✅ implemented and wired; real audits stay off until you declare prices and Go allowance |
| Step 7 — channel-audit advice after DEGRADED | ✅ local advice only; the channel-audit plugin does not exist on this host |
| L0 model signal (spec §2.4) — reasoning ratio + truncation | ✅ implemented; the reasoning rule is honest about `NO_REASONING_FIELD` on this host |

Test suite: `node --test` → **388 tests, 388 pass, 0 fail** (Node v24.20.0, Windows). Re-run it to get
your own number; the badge above reports this run.

V0.3 real-host acceptance — dual-route passive collection with complete thinking streams, a
28,878-byte thinking-body privacy comparison with zero leakage, the 16/16 gate plus real-host
high-risk `pwsh` interception, and one authorized real `/mqg check 1` (Go = 2 requests, official = 0;
L1 PASS, `UNKNOWN → HEALTHY`, budget reserve/settle) — is recorded in
[`CHANGELOG.md`](CHANGELOG.md) under `0.3.0`, together with the boundaries that were **not** verified
on the real host (Phase 6B paired probes, real `reasoningTokens`, real `max-tokens` truncation,
interactive hot reload). The `0.3.1` section lists correctness and performance fixes; the
`0.3.2` section adds automatic bounded retention. Both were validated by automated tests and local
microbenchmarks, not a new real-host active-probe run.

The current verification index — including which checks were verified on the real host in 0.3.0,
which are simulation-only, and what remains unverified — is in [`ACCEPTANCE.md`](ACCEPTANCE.md).

## Docs

- [`README.zh.md`](README.zh.md) — 完整中文说明（配置、命令、状态机、探针统计、本机能力事实、限制）
- [`SECURITY.md`](SECURITY.md) — what is recorded, what is never recorded, and how the gate behaves
- [`CHANGELOG.md`](CHANGELOG.md) — release notes
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — build/test rules, the privacy rule, and the `lib/` freshness rule
- [`ACCEPTANCE.md`](ACCEPTANCE.md) — 十二项总验收：本机实测 / 仅模拟 / 接口受阻 / 未获授权
- [`docs/VERIFICATION.md`](docs/VERIFICATION.md) — how to reproduce the real-host and real-pipeline evidence
- [`docs/DESIGN-ZH.md`](docs/DESIGN-ZH.md) — 中文深度设计与实测文档; in-depth design and measured notes
- [`docs/PROBE-BANK.md`](docs/PROBE-BANK.md) — probe bank, scoring rules and paired statistics (Step 5)
- [`docs/evidence/gate-real-pipeline.txt`](docs/evidence/gate-real-pipeline.txt) — recorded 16/16 gate run against the real tool pipeline (no network, no model)
- [`docs/evidence/real-host.txt`](docs/evidence/real-host.txt) — recorded mount + passive collection inside a real DSH host
- [`SPEC-STEP1.md`](SPEC-STEP1.md) … [`SPEC-STEP6.md`](SPEC-STEP6.md) — per-step implementation specs
- [`SPEC-L0-MODELSIGNAL.md`](SPEC-L0-MODELSIGNAL.md) — L0 model-signal spec

## Data handling in one paragraph

Every identifier is stored as a truncated HMAC digest. Prompts, answers, reasoning text,
tool bodies, free-text errors and credentials are never written. The store is three
append-only files under `$DSH_HOME/model-quality-guard`, written `0o600` in a `0o700`
directory. The gate can only add denials, and only after a route has been confirmed
`DEGRADED`. See [`SECURITY.md`](SECURITY.md) for the full statement.

## License

MIT — see [`LICENSE`](LICENSE). Not affiliated with DeepSeek; see the notice at the top.

## 中文摘要

MQG 是 DSH 的原生 Cordis 插件，只做被动观察：不额外发请求、不调模型，只把宿主已有的 attempt
用量与工具轨迹脱敏后写成 JSONL。它按 `provider × model × reasoning effort` 维护能力状态，只有证据
越过显式阈值才把路由判为 DEGRADED；降级期间高风险工具需要一次性人工授权。Prompt 正文、reasoning、
工具参数原文与自由文本错误永不落盘，只保留 HMAC 摘要与白名单字段。

Step 1–7 全部已实现并接线；真实主动审计需要你显式声明官方单价与 Go 额度占用后才会启动，
未声明时每一轮都会被安全跳过并说明缺哪一项。完整中文说明见 [`README.zh.md`](README.zh.md)，
十二项验收结论见 [`ACCEPTANCE.md`](ACCEPTANCE.md)。
