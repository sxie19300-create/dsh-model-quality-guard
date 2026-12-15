/**
 * Step 6 验收测试 · 轮次调度（`src/scheduler.ts`）。
 *
 * 原则：**全部离线**。`runProbeRound` / `buildRound` / `transport` / `budget` / `state` 全是假实现，
 * 唯一例外是最后一个测试用真实 `BudgetLedger` 验证 attemptId 与账本预留槽位真的对得上
 * （只写 `os.tmpdir()` 临时目录，测后清理；不发任何请求）。
 *
 * 运行：`node --test tests/scheduler.test.ts`。
 */

import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  checkLevel,
  fallbackRouteKey,
  LEVEL_PLAN,
  shouldRunDailyFirstBoot,
  type CheckOutcome,
  type DailyTriggerState,
  type RunProbeRoundOutput,
  type SchedulerConfig,
  type SchedulerDeps,
} from '../src/scheduler.ts'
import { type ProbeTransport } from '../src/transport.ts'
import { BudgetLedger } from '../src/ledger.ts'
import { JsonlFile } from '../src/state.ts'

/** 基准时刻：2026-03-10T08:00:00Z。 */
const NOW = Date.parse('2026-03-10T08:00:00.000Z')
/** 一天（毫秒）。 */
const DAY = 24 * 60 * 60 * 1000

/** 合成 transport：调度层不关心它怎么发，只要不是真的。 */
const syntheticTransport: ProbeTransport = {
  async send() {
    return { ok: true, rawOutput: 'SYNTHETIC_ANSWER' }
  },
}

/**
 * 合成路由：调度层只关心"两侧是否同名同档位"，不关心真实 provider 是谁。
 *
 * 故意不用 `DEFAULT_GO_ROUTE` / `DEFAULT_OFFICIAL_ROUTE`：那两个常量现在**故意留空**
 * （具体路由属于部署环境），拿它们当基准会让这些用例变成 `ROUTE_MISSING`。
 */
const TEST_GO_ROUTE = { provider: 'go-channel', model: 'shared-model', reasoningEffort: 'high' }
const TEST_OFFICIAL_ROUTE = { provider: 'official-channel', model: 'shared-model', reasoningEffort: 'high' }

/** 基准配置：两侧同名同档位（可比）、单价有限、审计开启。 */
function baseConfig(patch: Partial<SchedulerConfig> = {}): SchedulerConfig {
  return {
    go: { ...TEST_GO_ROUTE },
    official: { ...TEST_OFFICIAL_ROUTE },
    price: { officialInputUSDPerMTok: 0.5, officialOutputUSDPerMTok: 2 },
    maxProbeInputTokens: 1500,
    maxProbeOutputTokens: 512,
    goRoundAllowancePercent: 0.5,
    goRemainingPercent: 99.5,
    activeAuditEnabled: true,
    routeKey: 'route-key-synthetic',
    ...patch,
  }
}

/** L1 结果（2 题 Go 侧）。 */
function l1Result(patch: Partial<RunProbeRoundOutput> = {}): RunProbeRoundOutput {
  return {
    level: 1,
    bankVersion: 1,
    seed: 7,
    l1Verdict: 'PASS',
    outcomes: [],
    stats: { n: 2, validPairs: 2, b: 0, c: 2, delta: 2, p: 0.25, officialCorrectCount: 0 },
    scoring: [],
    requestsSent: { go: 2, official: 0 },
    technicalFailures: 0,
    ...patch,
  }
}

/** L2 结果（6 Go + 6 官方）。 */
function l2Result(patch: Partial<RunProbeRoundOutput> = {}): RunProbeRoundOutput {
  return {
    level: 2,
    bankVersion: 1,
    seed: 11,
    outcomes: [],
    stats: { n: 6, validPairs: 6, b: 1, c: 3, delta: 2, p: 0.01, officialCorrectCount: 6 },
    confirmation: { verdict: 'CONFIRMED', reasons: ['ALL_PAIRS_VALID', 'ALL_THRESHOLDS_MET'] },
    scoring: [],
    requestsSent: { go: 6, official: 6 },
    technicalFailures: 0,
    ...patch,
  }
}

/** L3 结果（12 Go + 12 官方）。 */
function l3Result(patch: Partial<RunProbeRoundOutput> = {}): RunProbeRoundOutput {
  return {
    level: 3,
    bankVersion: 1,
    seed: 13,
    outcomes: [],
    stats: { n: 12, validPairs: 12, b: 0, c: 6, delta: 6, p: 0.001, officialCorrectCount: 12 },
    confirmation: { verdict: 'NOT_CONFIRMED', reasons: ['ALL_PAIRS_VALID', 'DELTA_TOO_SMALL'] },
    recovery: { met: true, reasons: ['OFFICIAL_FLOOR_MET', 'B_WITHIN_LIMIT'] },
    scoring: [],
    requestsSent: { go: 12, official: 12 },
    technicalFailures: 0,
    ...patch,
  }
}

/** 记录到的所有依赖调用。 */
interface RigCalls {
  reserve: Record<string, unknown>[]
  settle: Record<string, unknown>[]
  releaseRound: { roundId: string; now: number; reason: string }[]
  recordRound: Record<string, unknown>[]
  buildRound: { level: 1 | 2 | 3; seed: number }[]
  runProbeRound: unknown[]
  audits: Record<string, unknown>[]
}

/** 假依赖装置。 */
interface Rig {
  deps: SchedulerDeps
  calls: RigCalls
}

/** `makeRig` 的可选行为注入。 */
interface RigOptions {
  config?: Partial<SchedulerConfig>
  result?: RunProbeRoundOutput
  runError?: Error
  reserveDeny?: { reason: string; detail: string }
  corrupt?: boolean
  transition?: unknown
}

/** 构造一整套假依赖（默认：L1 PASS、预留成功、状态健康）。 */
function makeRig(options: RigOptions = {}): Rig {
  const calls: RigCalls = {
    reserve: [],
    settle: [],
    releaseRound: [],
    recordRound: [],
    buildRound: [],
    runProbeRound: [],
    audits: [],
  }
  const deps: SchedulerDeps = {
    transport: syntheticTransport,
    buildRound(input) {
      calls.buildRound.push(input)
      return { level: input.level, seed: input.seed, pairs: [] }
    },
    async runProbeRound(input) {
      calls.runProbeRound.push(input)
      if (options.runError !== undefined) throw options.runError
      return options.result ?? l1Result()
    },
    budget: {
      async reserve(input) {
        calls.reserve.push(input as Record<string, unknown>)
        if (options.reserveDeny !== undefined) return { ok: false, ...options.reserveDeny }
        return { ok: true }
      },
      async settle(input) {
        calls.settle.push(input as Record<string, unknown>)
        return { duplicate: false }
      },
      async releaseRound(input) {
        calls.releaseRound.push(input)
        return { released: true }
      },
    },
    state: {
      recordRound(input) {
        calls.recordRound.push(input as Record<string, unknown>)
        return options.transition
      },
      route() {
        return { state: 'HEALTHY' }
      },
      corrupt: options.corrupt,
    },
    emitAudit(record) {
      calls.audits.push(record)
    },
    config: baseConfig(options.config),
    now: () => NOW,
  }
  return { deps, calls }
}

/** 断言 `skipped` 并取出结果。 */
function skippedOf(outcome: CheckOutcome): Extract<CheckOutcome, { kind: 'skipped' }> {
  if (outcome.kind !== 'skipped') assert.fail(`预期 skipped，实际是 ${outcome.kind}`)
  return outcome
}

/** 断言 `completed` 并取出结果。 */
function completedOf(outcome: CheckOutcome): Extract<CheckOutcome, { kind: 'completed' }> {
  if (outcome.kind !== 'completed') assert.fail(`预期 completed，实际是 ${outcome.kind}`)
  return outcome
}

/** 断言 `failed` 并取出结果。 */
function failedOf(outcome: CheckOutcome): Extract<CheckOutcome, { kind: 'failed' }> {
  if (outcome.kind !== 'failed') assert.fail(`预期 failed，实际是 ${outcome.kind}`)
  return outcome
}

/** 删除临时目录（Windows 上 `rm -r` 可能与锁文件删除竞争，带重试）。 */
async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25)
      })
    }
  }
  await rm(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// 1–3：L3 二次确认 与 审计开关
// ---------------------------------------------------------------------------

test('activeAuditEnabled:false → skipped / AUDIT_DISABLED（且不预留）', async () => {
  const rig = makeRig({ config: { activeAuditEnabled: false } })
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-audit-off' }))
  assert.equal(outcome.reason, 'AUDIT_DISABLED')
  assert.equal(rig.calls.reserve.length, 0)
  assert.equal(rig.calls.runProbeRound.length, 0)
  assert.equal(rig.calls.audits.length, 0)
})

test('L3 未确认 → skipped / L3_REQUIRES_CONFIRMATION，detail 含 24 次请求与最坏费用', async () => {
  // 同时把审计关掉，用来证明"L3 未确认"排在"AUDIT_DISABLED"之前。
  const rig = makeRig({ config: { activeAuditEnabled: false }, result: l3Result() })
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 3, roundId: 'r-l3-noconfirm' }))
  assert.equal(outcome.reason, 'L3_REQUIRES_CONFIRMATION')
  assert.ok(outcome.detail.includes('24'), `detail 应含请求数 24：${outcome.detail}`)
  assert.ok(outcome.detail.includes('USD'), `detail 应含最坏费用：${outcome.detail}`)
  assert.ok(outcome.detail.includes('confirm'), `detail 应提示确认开关：${outcome.detail}`)
  assert.equal(rig.calls.reserve.length, 0)
})

test('L3 已确认 → 继续（12 Go + 12 官方 = 24 次结算）', async () => {
  const rig = makeRig({ result: l3Result() })
  const outcome = completedOf(
    await checkLevel({ deps: rig.deps, level: 3, confirmed: true, roundId: 'r-l3-confirmed' }),
  )
  assert.equal(outcome.level, 3)
  assert.equal(rig.calls.runProbeRound.length, 1)
  assert.equal(rig.calls.settle.length, LEVEL_PLAN[3].networkAttempts)
})

test('判定顺序：AUDIT_DISABLED 先于 ROUTE_NOT_COMPARABLE', async () => {
  const rig = makeRig({
    config: {
      activeAuditEnabled: false,
      official: { ...TEST_OFFICIAL_ROUTE, model: 'other-model' },
    },
  })
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 2, roundId: 'r-order' }))
  assert.equal(outcome.reason, 'AUDIT_DISABLED')
})

// ---------------------------------------------------------------------------
// 4–5：可比性（L1 不检查）
// ---------------------------------------------------------------------------

test('L2 但两侧路由不可比 → skipped / ROUTE_NOT_COMPARABLE', async () => {
  const rig = makeRig({ config: { official: { ...TEST_OFFICIAL_ROUTE, model: 'other-model' } } })
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 2, roundId: 'r-l2-incomparable' }))
  assert.equal(outcome.reason, 'ROUTE_NOT_COMPARABLE')
  assert.ok(outcome.detail.includes('MODEL_MISMATCH'), outcome.detail)
  assert.equal(rig.calls.reserve.length, 0)
})

test('effort 不同也算不可比（L3）', async () => {
  const rig = makeRig({ config: { official: { ...TEST_OFFICIAL_ROUTE, reasoningEffort: 'low' } } })
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 3, confirmed: true, roundId: 'r-l3-effort' }))
  assert.equal(outcome.reason, 'ROUTE_NOT_COMPARABLE')
  assert.ok(outcome.detail.includes('EFFORT_MISMATCH'), outcome.detail)
})

test('L1 不可比也照跑（L1 只有 Go 侧，不需要对照）', async () => {
  const rig = makeRig({ config: { official: { ...TEST_OFFICIAL_ROUTE, model: 'other-model' } } })
  const outcome = completedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-l1-only-go' }))
  assert.equal(outcome.level, 1)
  assert.equal(rig.calls.runProbeRound.length, 1)
})

// ---------------------------------------------------------------------------
// 6–8：成本可计算性 与 预算拒绝
// ---------------------------------------------------------------------------

test('官方单价为 0 → L2 skipped / COST_UNCOMPUTABLE（不支持真实审计）', async () => {
  const rig = makeRig({
    config: { price: { officialInputUSDPerMTok: 0, officialOutputUSDPerMTok: 2 } },
    result: l2Result(),
  })
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 2, roundId: 'r-l2-cost' }))
  assert.equal(outcome.reason, 'COST_UNCOMPUTABLE')
  assert.ok(outcome.detail.includes('officialInputUSDPerMTok'), outcome.detail)
  assert.equal(rig.calls.reserve.length, 0)
})

test('goRoundAllowancePercent 为 0 → L1 skipped / COST_UNCOMPUTABLE', async () => {
  const rig = makeRig({ config: { goRoundAllowancePercent: 0 } })
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-l1-go-cost' }))
  assert.equal(outcome.reason, 'COST_UNCOMPUTABLE')
  assert.ok(outcome.detail.includes('goRoundAllowancePercent'), outcome.detail)
  assert.equal(rig.calls.reserve.length, 0)
})

test('budget.reserve 拒绝 → skipped / BUDGET_DENIED，detail 带上账本原因', async () => {
  const rig = makeRig({ reserveDeny: { reason: 'ROUTINE_DAILY_CAP', detail: '当日次数已满' } })
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-denied' }))
  assert.equal(outcome.reason, 'BUDGET_DENIED')
  assert.ok(outcome.detail.includes('ROUTINE_DAILY_CAP'), outcome.detail)
  assert.ok(outcome.detail.includes('当日次数已满'), outcome.detail)
  assert.equal(rig.calls.runProbeRound.length, 0)
  assert.equal(rig.calls.audits.length, 0)
})

test('最坏情况被完整传给账本（请求数 / 费用 / Go 额度占比）', async () => {
  const rig = makeRig({ result: l2Result() })
  completedOf(await checkLevel({ deps: rig.deps, level: 2, roundId: 'r-worst' }))
  const reserved = rig.calls.reserve[0]
  assert.ok(reserved !== undefined)
  assert.equal(reserved.roundId, 'r-worst')
  assert.equal(reserved.level, 2)
  assert.equal(reserved.now, NOW)
  const worstCase = reserved.worstCase as Record<string, number>
  assert.equal(worstCase.networkAttempts, 12)
  assert.equal(worstCase.officialRequests, 6)
  assert.equal(worstCase.goRequests, 6)
  assert.equal(worstCase.goAllowancePercent, 0.5)
  // 6 × (1500 × 0.5 + 512 × 2) / 1e6
  assert.equal(worstCase.officialCostUSD, (6 * (1500 * 0.5 + 512 * 2)) / 1e6)
})

// ---------------------------------------------------------------------------
// 9–10：正常路径 与 结算编号
// ---------------------------------------------------------------------------

test('正常 L1：reserve 1 次、runProbeRound 1 次、settle 次数 = requestsSent 总数', async () => {
  const rig = makeRig()
  const outcome = completedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-l1-ok' }))
  assert.equal(outcome.roundId, 'r-l1-ok')
  assert.equal(rig.calls.reserve.length, 1)
  assert.equal(rig.calls.buildRound.length, 1)
  assert.equal(rig.calls.runProbeRound.length, 1)
  assert.equal(rig.calls.settle.length, 2)
  assert.equal(rig.calls.audits.length, 1)
  // buildRound 拿到的是从 roundId 派生出的确定性 seed（整数、落在 [0, 2^31) 内）
  assert.equal(rig.calls.buildRound[0]?.level, 1)
  const seed = rig.calls.buildRound[0]?.seed
  assert.equal(typeof seed, 'number')
  assert.ok(Number.isInteger(seed), `seed 必须是整数：${String(seed)}`)
  assert.ok(seed >= 0 && seed < 2 ** 31, `seed 必须落在 [0, 2^31)：${String(seed)}`)
  // 审计里的 seed 来自 runProbeRound 的回显（生产里它等于 buildRound 的 seed）。
  assert.equal(rig.calls.audits[0]?.seed, 7)
})

test('同一 roundId 两次运行 → 派生出的 seed 相同（可复现）', async () => {
  const first = makeRig()
  const second = makeRig()
  await checkLevel({ deps: first.deps, level: 1, roundId: 'r-seed-stable' })
  await checkLevel({ deps: second.deps, level: 1, roundId: 'r-seed-stable' })
  assert.equal(first.calls.buildRound[0]?.seed, second.calls.buildRound[0]?.seed)
  const other = makeRig()
  await checkLevel({ deps: other.deps, level: 1, roundId: 'r-seed-other' })
  assert.notEqual(other.calls.buildRound[0]?.seed, first.calls.buildRound[0]?.seed)
})

test('settle 的 attemptId 形如 ${roundId}#1、${roundId}#2（与账本预留的编号约定一致）', async () => {
  const rig = makeRig()
  completedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-settle' }))
  assert.deepEqual(
    rig.calls.settle.map((call) => call.attemptId),
    ['r-settle#1', 'r-settle#2'],
  )
  assert.deepEqual(
    rig.calls.settle.map((call) => (call.actual as Record<string, unknown>).status),
    ['unknown', 'unknown'],
  )
})

test('L2 先结算 Go 侧再结算官方侧（1-based 编号连续）', async () => {
  const rig = makeRig({ result: l2Result() })
  completedOf(await checkLevel({ deps: rig.deps, level: 2, roundId: 'r-l2-settle' }))
  assert.deepEqual(
    rig.calls.settle.map((call) => call.attemptId),
    ['r-l2-settle#1', 'r-l2-settle#2', 'r-l2-settle#3', 'r-l2-settle#4', 'r-l2-settle#5', 'r-l2-settle#6',
      'r-l2-settle#7', 'r-l2-settle#8', 'r-l2-settle#9', 'r-l2-settle#10', 'r-l2-settle#11', 'r-l2-settle#12'],
  )
})

// ---------------------------------------------------------------------------
// 11–15：状态转移
// ---------------------------------------------------------------------------

test('L1 PASS → state.recordRound 收到 verdict:PASS 与被测路由身份', async () => {
  const rig = makeRig({ transition: { to: 'HEALTHY', reason: 'L1_PASS_BASELINE' } })
  const outcome = completedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-l1-pass' }))
  const recorded = rig.calls.recordRound[0]
  assert.ok(recorded !== undefined)
  assert.equal(recorded.verdict, 'PASS')
  assert.equal(recorded.level, 1)
  assert.equal(recorded.now, NOW)
  assert.equal(recorded.routeKey, 'route-key-synthetic')
  assert.equal(recorded.provider, TEST_GO_ROUTE.provider)
  assert.equal(recorded.model, TEST_GO_ROUTE.model)
  assert.equal(recorded.reasoningEffort, TEST_GO_ROUTE.reasoningEffort)
  assert.equal(recorded.confirmed, undefined)
  assert.deepEqual(outcome.transition, { to: 'HEALTHY', reason: 'L1_PASS_BASELINE' })
})

test('L1 TECHNICAL_FAILURE → recordRound 收到 verdict:TECHNICAL_FAILURE', async () => {
  const rig = makeRig({ result: l1Result({ l1Verdict: 'TECHNICAL_FAILURE', technicalFailures: 2 }) })
  completedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-l1-tech' }))
  assert.equal(rig.calls.recordRound[0]?.verdict, 'TECHNICAL_FAILURE')
})

test('L2 CONFIRMED → recordRound 收到 confirmed:true 与 verdict:FAIL（确认即能力失败）', async () => {
  const rig = makeRig({ result: l2Result({ confirmation: { verdict: 'CONFIRMED', reasons: ['ALL_THRESHOLDS_MET'] } }) })
  completedOf(await checkLevel({ deps: rig.deps, level: 2, roundId: 'r-l2-confirmed' }))
  const recorded = rig.calls.recordRound[0]
  assert.equal(recorded?.confirmed, true)
  assert.equal(recorded?.verdict, 'FAIL')
})

test('L2 NOT_CONFIRMED → recordRound 收到 verdict:INCONCLUSIVE（不置 confirmed）', async () => {
  const rig = makeRig({ result: l2Result({ confirmation: { verdict: 'NOT_CONFIRMED', reasons: ['DELTA_TOO_SMALL'] } }) })
  completedOf(await checkLevel({ deps: rig.deps, level: 2, roundId: 'r-l2-not' }))
  const recorded = rig.calls.recordRound[0]
  assert.equal(recorded?.verdict, 'INCONCLUSIVE')
  assert.equal(recorded?.confirmed, undefined)
})

test('L3 recovery.met === true → recordRound 收到 recoveryMet:true 且 verdict:PASS', async () => {
  const rig = makeRig({ result: l3Result() })
  completedOf(await checkLevel({ deps: rig.deps, level: 3, confirmed: true, roundId: 'r-l3-recovery' }))
  const recorded = rig.calls.recordRound[0]
  assert.equal(recorded?.recoveryMet, true)
  assert.equal(recorded?.verdict, 'PASS', '状态机 DEGRADED → RECOVERING 要求 recoveryMet + PASS')
})

// ---------------------------------------------------------------------------
// 16–17 / 19：异常、审计白名单、状态损坏
// ---------------------------------------------------------------------------

test('runProbeRound 抛错（可能已发出）→ failed，且不释放 held 预算', async () => {
  const rig = makeRig({ runError: new TypeError('boom in probe') })
  const outcome = failedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-throw' }))
  assert.equal(outcome.reason, 'INTERNAL')
  assert.equal(outcome.detail, 'TypeError')
  assert.equal(rig.calls.releaseRound.length, 0, '网络阶段开始后不能证明未发出，必须保留 held')
  assert.equal(rig.calls.recordRound.length, 0)
  assert.equal(rig.calls.audits.length, 0)
})

test('buildRound 抛错（尚未进入网络阶段）→ 释放本轮 held', async () => {
  const rig = makeRig()
  rig.deps.buildRound = () => { throw new RangeError('bad round') }
  const outcome = failedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-build-throw' }))
  assert.equal(outcome.detail, 'RangeError')
  assert.equal(rig.calls.releaseRound.length, 1)
  assert.equal(rig.calls.releaseRound[0]?.roundId, 'r-build-throw')
  assert.ok(rig.calls.releaseRound[0]?.reason.startsWith('INTERNAL'), rig.calls.releaseRound[0]?.reason)
})

test('budget.settle 抛错 → failed，不外泄异常且不释放可能已发出的预算', async () => {
  const rig = makeRig()
  rig.deps.budget.settle = async () => {
    throw new RangeError('SECRET settle explosion')
  }
  const outcome = failedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-settle-throw' }))
  assert.equal(outcome.reason, 'INTERNAL')
  assert.equal(outcome.detail, 'RangeError')
  assert.ok(!JSON.stringify(outcome).includes('SECRET'))
  assert.equal(rig.calls.releaseRound.length, 0)
})

test('budget.settle 返回 ok:false → failed，且不提交状态/审计', async () => {
  const rig = makeRig()
  rig.deps.budget.settle = async () => ({ ok: false, reason: 'LEDGER_CORRUPT' })
  const outcome = failedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-settle-deny' }))
  assert.equal(outcome.reason, 'INTERNAL')
  assert.equal(rig.calls.recordRound.length, 0)
  assert.equal(rig.calls.audits.length, 0)
  assert.equal(rig.calls.releaseRound.length, 0)
})

test('state.flush 拒绝 → failed，且不提交审计/释放预算', async () => {
  const rig = makeRig()
  rig.deps.state.flush = async () => { throw new Error('disk full') }
  const outcome = failedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-flush-deny' }))
  assert.equal(outcome.reason, 'INTERNAL')
  assert.equal(rig.calls.audits.length, 0)
  // 发完并结算后才进入 flush；这里只允许释放“未使用的槽位”，不能按 INTERNAL 释放。
  assert.ok(rig.calls.releaseRound.every((call) => call.reason === 'UNUSED_ATTEMPTS_AFTER_ROUND'))
})

test('审计记录不含题面/答卷（result 里塞了 SECRET_PROMPT 也不出现）', async () => {
  const rig = makeRig({
    result: l1Result({
      outcomes: [{ pairIndex: 0, questionId: 'q0', prompt: 'SECRET_PROMPT', goRawOutput: 'SECRET_ANSWER' }],
      scoring: [{ questionId: 'q0', extracted: 'SECRET_PROMPT' }],
    }),
  })
  completedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-audit' }))
  assert.equal(rig.calls.audits.length, 1)
  const audit = rig.calls.audits[0]
  assert.ok(audit !== undefined)
  const serialized = JSON.stringify(audit)
  assert.ok(!serialized.includes('SECRET'), serialized)
  assert.equal(audit.kind, 'probe-round')
  assert.equal(audit.v, 1)
  assert.equal(audit.roundId, 'r-audit')
  assert.equal(audit.level, 1)
  assert.equal(audit.l1Verdict, 'PASS')
  assert.deepEqual(audit.requestsSent, { go: 2, official: 0 })
  assert.equal(audit.technicalFailures, 0)
  // 只写统计与标签：不写 outcomes / scoring。
  assert.equal('outcomes' in audit, false)
  assert.equal('scoring' in audit, false)
  assert.deepEqual(audit.stats, { n: 2, validPairs: 2, b: 0, c: 2, delta: 2, p: 0.25, officialCorrectCount: 0 })
})

test('状态损坏 → skipped / CORRUPT_STATE（不做任何预留）', async () => {
  const rig = makeRig({ corrupt: true })
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-corrupt' }))
  assert.equal(outcome.reason, 'CORRUPT_STATE')
  assert.equal(rig.calls.reserve.length, 0)
  assert.equal(rig.calls.runProbeRound.length, 0)
})

test('state.route() 抛错同样视为状态损坏', async () => {
  const rig = makeRig()
  rig.deps.state.route = () => {
    throw new Error('SECRET state corruption')
  }
  const outcome = skippedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-corrupt-2' }))
  assert.equal(outcome.reason, 'CORRUPT_STATE')
  assert.ok(!JSON.stringify(outcome).includes('SECRET'))
})

test('缺省 routeKey 时退化为确定性占位键（演练用）', async () => {
  const rig = makeRig({ config: { routeKey: undefined } })
  completedOf(await checkLevel({ deps: rig.deps, level: 1, roundId: 'r-fallback-key' }))
  assert.equal(rig.calls.recordRound[0]?.routeKey, fallbackRouteKey(TEST_GO_ROUTE))
})

// ---------------------------------------------------------------------------
// 18：每日首启
// ---------------------------------------------------------------------------

test('shouldRunDailyFirstBoot：首次 true，同日第二次 false，跨日又 true', () => {
  const state: DailyTriggerState = {}
  const first = shouldRunDailyFirstBoot({ state, now: NOW, timeZoneOffsetMinutes: 0 })
  assert.equal(first.should, true)
  assert.equal(first.dayKey, '2026-03-10')
  assert.equal(first.reason, undefined)

  const second = shouldRunDailyFirstBoot({ state, now: NOW + 60 * 60 * 1000, timeZoneOffsetMinutes: 0 })
  assert.equal(second.should, false)
  assert.equal(second.reason, 'ALREADY_RAN_TODAY')
  assert.equal(second.dayKey, '2026-03-10')

  const nextDay = shouldRunDailyFirstBoot({ state, now: NOW + DAY, timeZoneOffsetMinutes: 0 })
  assert.equal(nextDay.should, true)
  assert.equal(nextDay.dayKey, '2026-03-11')
})

test('shouldRunDailyFirstBoot：时区偏移决定日键（东八区 08:00Z 已是当天 16:00）', () => {
  const state: DailyTriggerState = {}
  // UTC+8 下 NOW(08:00Z) → 本地 16:00 → 2026-03-10
  const local = shouldRunDailyFirstBoot({ state, now: NOW, timeZoneOffsetMinutes: 480 })
  assert.equal(local.dayKey, '2026-03-10')
  // 同一时刻在 UTC-10 下是 2026-03-09 22:00 → 不同日键
  const other = shouldRunDailyFirstBoot({ state, now: NOW, timeZoneOffsetMinutes: -600 })
  assert.equal(other.should, true)
  assert.equal(other.dayKey, '2026-03-09')
})

// ---------------------------------------------------------------------------
// 20：与真实账本对账（验证 attemptId 约定，不发任何请求）
// ---------------------------------------------------------------------------

test('与真实 BudgetLedger 对账：每个预留槽位都被结算（attemptId 约定一致）', async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-scheduler-'))
  t.after(async () => {
    await removeDir(dir)
  })
  const auditFile = join(dir, 'audit.jsonl')
  const ledger = new BudgetLedger(new JsonlFile(auditFile))
  await ledger.load()

  const rig = makeRig()
  const deps: SchedulerDeps = { ...rig.deps, budget: ledger }
  completedOf(await checkLevel({ deps, level: 1, roundId: 'round-int-1' }))

  // 账本视角：两个预留槽位都被结算成 unknown（保守占用），没有幽灵 attempt。
  const reservations = ledger.unsettledReservations(NOW)
  assert.equal(reservations.length, 1)
  const reservation = reservations[0]
  assert.ok(reservation !== undefined)
  assert.deepEqual(
    reservation.attempts.map((attempt) => attempt.attemptId),
    ['round-int-1#1', 'round-int-1#2'],
  )
  assert.deepEqual(
    reservation.attempts.map((attempt) => attempt.status),
    ['unknown', 'unknown'],
  )

  // 文件视角：每条 budget-settle 的 attemptId 都能在 budget-reserve 里找到。
  const records = (await readFile(auditFile, 'utf8'))
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  const reserveRecord = records.find((record) => record.kind === 'budget-reserve' && record.roundId === 'round-int-1')
  assert.ok(reserveRecord !== undefined, '缺少 budget-reserve 记录')
  const reservedIds = (reserveRecord.attempts as { attemptId: string }[]).map((attempt) => attempt.attemptId)
  const settledIds = records
    .filter((record) => record.kind === 'budget-settle' && record.roundId === 'round-int-1')
    .map((record) => record.attemptId as string)
  assert.deepEqual(reservedIds, ['round-int-1#1', 'round-int-1#2'])
  assert.deepEqual(settledIds, reservedIds)
})
