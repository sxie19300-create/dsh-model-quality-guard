# Security policy

## What this plugin touches

MQG is an observability plugin. It reads the event stream the host already produces and
writes three append-only files. It does **not** send network requests unless you explicitly
run `/mqg check`, and it does **not** read your prompts back out.

### Data it records

| File | Contents |
| --- | --- |
| `telemetry.jsonl` | Per-attempt token buckets, finish reasons, latency, and per-tool-call records |
| `audit.jsonl` | Probe rounds, budget reservations, loop signals, rule availability, config diagnoses, channel-audit advice |
| `state.jsonl` | Route state transitions, route snapshots, a `meta` record holding the pseudonymization key |

### Data it never records

- Prompt text, model answers, or reasoning text
- Tool argument bodies or tool result bodies
- Free-text error messages (only structured error **codes**)
- API keys, credentials, credential headers, or URLs carrying credentials or query strings

Every identifier (session, agent, tool call, tool arguments, target, provider request id,
route key) is stored only as a truncated `HMAC-SHA256` digest. The 32-byte key lives in
`state.jsonl`'s first `meta` record and is never written to the other two files. Deleting
the store directory drops all linkage.

## Filesystem handling

- Store directory `0o700` when created (an existing directory keeps its own mode).
- Files are `0o600`: created that way, and re-tightened on every open, so a file that was left
  world-readable by an older version or another tool does not stay that way.
- Appends are serialized in-process and guarded across processes by a `<file>.lock` sibling.
- A single record larger than 8 KiB is rejected rather than written.
- A half-written trailing line is repaired and reported; a **mid-file** parse failure marks
  the affected state or budget as unusable instead of silently continuing.

## The high-risk gate

The gate is **inactive unless a route has been confirmed `DEGRADED`**, and it only ever
adds denials — it can never grant a permission the host would otherwise refuse. One-shot
authorizations live in memory only, expire after five minutes, and are consumed by the
synchronous final guard so an aborted call cannot burn a grant.

`/mqg unlock` refuses by default (`OPERATOR_UNVERIFIED`) because DSH commands do not carry a
verifiable sender identity on this host. Setting `unlockOperatorVerified: true` is an explicit
opt-in to unverified command-based release; status keeps reporting `operator: unverified`.

## Reporting a vulnerability

Open a private security advisory on the repository, or email the address on the GitHub
profile. Please do not file a public issue for anything that could leak store contents or
bypass the gate.

## Scope notes

- Telemetry is only as trustworthy as the host's usage numbers. Adapters that do not
  populate a bucket leave it absent — absent buckets are never treated as zero.
- A local attacker who can read the store directory can read pseudonymized metadata; they
  cannot recover prompts because prompts are never written.
