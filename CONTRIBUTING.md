# Contributing

Thanks for taking a look. This is a small, single-maintainer plugin; the rules below keep it
reviewable.

## Ground rules

1. **Never commit real telemetry.** Fixtures must use synthetic data only: fake session ids,
   fake digests, fake credentials generated at runtime. The test suite already does this —
   keep it that way.
2. **Prompts, answers, reasoning text and tool bodies never appear in logs or tests.** If a
   test needs them, it uses literals like `SECRET_PROMPT` that cannot be confused with real data.
3. **`lib/` is committed.** After changing anything under `src/`, run `pnpm run build` and
   commit the regenerated `lib/` in the same change. CI fails when `lib/` drifts from `src/`.
4. **Keep the observation path offline.** Nothing on the `session/event` path may call a model,
   open a socket, or perform I/O on the hot path. Only `/mqg check` (through `src/transport.ts`)
   may reach `ctx.llm.stream`.

## Workflow

```bash
pnpm install
pnpm run check     # tsc for src and tests
pnpm run build     # regenerate lib/
pnpm test          # node --test
```

Node.js ≥ 24 is required because the tests run TypeScript directly through the built-in type
stripping.

## Pull requests

- One logical change per pull request.
- Explain **why**, not just **what**; link the relevant section of the spec when behaviour is
  deliberate (several current behaviours are spec-driven, e.g. fail-closed classification).
- If you change observable behaviour, update `CHANGELOG.md` under `## [Unreleased]`.
- If you change a documented guarantee (what is recorded, what is never recorded, when the gate
  fires), update `SECURITY.md` and `README.md` in the same pull request.

## Reporting security issues

Please do not open a public issue. See [SECURITY.md](SECURITY.md).
