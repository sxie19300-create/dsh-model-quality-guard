/**
 * Step 3 验收测试 · 能力状态机（`src/statemachine.ts`）。
 *
 * 原则：全部离线、全部写 `os.tmpdir()` 临时目录、测后清理；只喂合成结论，
 * 不跑任何探针、不依赖 DSH 运行时。
 *
 * 运行：`node --test tests/state.test.ts`（Node 24 原生类型剥离直接跑 `.ts`）。
 */

import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { compactJsonl, JsonlFile, quarantineJsonl } from '../src/state.ts'
import {
  BASELINE_TTL_MS,
  PENDING_L2_TTL_MS,
  StateMachine,
  type RouteSnapshot,
  type RoundInput,
} from '../src/statemachine.ts'

/** 路由 A（合成，不对应任何真实模型调用）。 */
const ROUTE_A = 'opencode-go/deepseek-v4.1-flash|medium'
const ROUTE_B = 'opencode-go/deepseek-v4-pro|high'
const ROUTE_C = 'opencode-go/deepseek-v4.1-flash|low'
const ROUTE_D = 'deepseek/official|default'

const META_A = {
  routeKey: ROUTE_A,
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  reasoningEffort: 'medium',
}
const META_B = { ...META_A, routeKey: ROUTE_B, model: 'deepseek-v4-pro', reasoningEffort: 'high' }
const META_C = { ...META_A, routeKey: ROUTE_C, reasoningEffort: 'low' }
const META_D = { routeKey: ROUTE_D, provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'default' }

/** 基准时刻（2026-03-10T00:00:00Z）。 */
const T0 = Date.parse('2026-03-10T00:00:00.000Z')

/**
 * 删除临时目录（Windows 上 `rm -r` 可能与仍在收尾的追加/锁文件删除竞争，
 * 报 `ENOTEMPTY`，因此带短暂重试；最终仍失败就让测试失败，不掩盖真问题）。
 */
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

/** 建一个测后自动清理的临时目录。 */
async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-state-'))
  t.after(async () => {
    await removeDir(dir)
  })
  return dir
}

/** 建一个已 `load()` 的状态机。 */
async function machine(dir: string): Promise<StateMachine> {
  const stateMachine = new StateMachine(new JsonlFile(join(dir, 'state.jsonl')))
  await stateMachine.load()
  return stateMachine
}

/** 构造一轮输入（默认 L1 PASS）。 */
function round(now: number, patch: Partial<RoundInput> = {}): RoundInput {
  return { ...META_A, level: 1, verdict: 'PASS', now, ...patch }
}

/** 另一条路由的一轮输入。 */
function roundOf(meta: typeof META_A, now: number, patch: Partial<RoundInput> = {}): RoundInput {
  return { ...meta, level: 1, verdict: 'PASS', now, ...patch }
}

/** 取路由快照，不存在就直接失败。 */
function routeOrFail(stateMachine: StateMachine, routeKey: string): RouteSnapshot {
  const snapshot = stateMachine.route(routeKey)
  if (snapshot === undefined) assert.fail(`路由 ${routeKey} 的快照不存在`)
  return snapshot
}

/** 把路由 A 推到 DEGRADED（HEALTHY → SUSPECT → DEGRADED）。 */
function makeDegraded(stateMachine: StateMachine, at: number): void {
  stateMachine.recordRound(round(at))
  stateMachine.recordRound(round(at + 1000, { verdict: 'FAIL' }))
  stateMachine.recordRound(round(at + 2000, { level: 2, confirmed: true }))
}

/** 把路由 A 从 DEGRADED 推到 RECOVERING。 */
function makeRecovering(stateMachine: StateMachine, at: number): void {
  makeDegraded(stateMachine, at)
  stateMachine.recordRound(round(at + 3000, { level: 3, recoveryMet: true }))
}

test('1. UNKNOWN 收到首轮有效 L1 PASS → HEALTHY（建立本地初始能力基准）', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  const transition = stateMachine.recordRound(round(T0))
  assert.ok(transition, '首轮 L1 PASS 必须产生一次转移')
  assert.equal(transition.from, 'UNKNOWN')
  assert.equal(transition.to, 'HEALTHY')
  assert.equal(transition.reason, 'L1_PASS_BASELINE')
  assert.equal(transition.level, 1)
  assert.equal(transition.evidence?.l1Verdict, 'PASS')
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'HEALTHY')
  assert.equal(snapshot.passStreak, 1)
  assert.equal(snapshot.failStreak, 0)
  assert.equal(snapshot.lastBaselineAt, T0)
  await stateMachine.flush()
  assert.deepEqual(stateMachine.stats().byState, {
    UNKNOWN: 0,
    HEALTHY: 1,
    SUSPECT: 0,
    DEGRADED: 0,
    RECOVERING: 0,
  })
})

test('2. UNKNOWN 收到 L1 FAIL → SUSPECT，并登记待办 L2（48 小时后到期）', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  const transition = stateMachine.recordRound(
    round(T0, { verdict: 'FAIL', b: 0, c: 2, n: 2, p: 0 }),
  )
  assert.ok(transition)
  assert.equal(transition.from, 'UNKNOWN')
  assert.equal(transition.to, 'SUSPECT')
  assert.equal(transition.reason, 'L1_FAIL')
  assert.equal(transition.evidence?.c, 2)
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'SUSPECT')
  assert.equal(snapshot.failStreak, 1)
  assert.equal(snapshot.lastBaselineAt, undefined)
  assert.ok(snapshot.pendingL2, 'SUSPECT 必须登记待办 L2')
  assert.equal(snapshot.pendingL2.expiresAt, T0 + PENDING_L2_TTL_MS)
  // SUSPECT 不激活门禁。
  assert.equal(stateMachine.gateActive(ROUTE_A), false)
})

test('3. HEALTHY 收到有效 MODEL_SIGNAL → SUSPECT', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  stateMachine.recordRound(round(T0))
  const transition = stateMachine.recordModelSignal({ ...META_A, now: T0 + 1000 })
  assert.ok(transition)
  assert.equal(transition.from, 'HEALTHY')
  assert.equal(transition.to, 'SUSPECT')
  assert.equal(transition.reason, 'MODEL_SIGNAL')
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'SUSPECT')
  assert.equal(snapshot.modelSignalActive, true)
  assert.ok(snapshot.pendingL2)
})

test('4. SUSPECT 连续两轮有效 L1 PASS 且 L0 异常已消失 → HEALTHY', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  stateMachine.recordRound(round(T0, { verdict: 'FAIL' }))
  assert.equal(routeOrFail(stateMachine, ROUTE_A).state, 'SUSPECT')
  const first = stateMachine.recordRound(round(T0 + 1000, { l0SignalCleared: true }))
  assert.equal(first, undefined, '只有一轮 PASS 还不能恢复')
  assert.equal(routeOrFail(stateMachine, ROUTE_A).state, 'SUSPECT')
  const second = stateMachine.recordRound(round(T0 + 2000, { l0SignalCleared: true }))
  assert.ok(second)
  assert.equal(second.from, 'SUSPECT')
  assert.equal(second.to, 'HEALTHY')
  assert.equal(second.reason, 'L1_PASS_X2')
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'HEALTHY')
  assert.equal(snapshot.pendingL2, undefined)
  assert.equal(snapshot.lastBaselineAt, T0 + 2000)
})

test('5. SUSPECT 两轮 PASS 但 L0 异常未消失（l0SignalCleared=false）→ 不转移', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  // V0.3：只有"有待清除 L0 信号"的 SUSPECT 才受 l0SignalCleared 约束。
  // 先建立 HEALTHY，再让 L0 信号把路由推进 SUSPECT。
  stateMachine.recordRound(round(T0))
  stateMachine.recordModelSignal({ ...META_A, now: T0 + 500, trigger: 'TRUNCATION', groupKey: 'g-trunc' })
  const first = stateMachine.recordRound(round(T0 + 1000, { l0SignalCleared: false }))
  const second = stateMachine.recordRound(round(T0 + 2000, { l0SignalCleared: false }))
  assert.equal(first, undefined)
  assert.equal(second, undefined)
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'SUSPECT')
  assert.equal(snapshot.passStreak, 2, 'streak 照常累加，只是不满足转移条件')
})

test('6. SUSPECT 收到 L2 确认（confirmed:true）→ DEGRADED，并清掉待办 L2', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  stateMachine.recordRound(round(T0, { verdict: 'FAIL' }))
  const transition = stateMachine.recordRound(round(T0 + 1000, { level: 2, confirmed: true }))
  assert.ok(transition)
  assert.equal(transition.from, 'SUSPECT')
  assert.equal(transition.to, 'DEGRADED')
  assert.equal(transition.reason, 'L2_CONFIRMED')
  assert.equal(transition.level, 2)
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'DEGRADED')
  assert.equal(snapshot.degradedAt, T0 + 1000)
  assert.notEqual(snapshot.degradedEvidence, undefined)
  assert.equal(snapshot.pendingL2, undefined)
  assert.equal(stateMachine.gateActive(ROUTE_A), true, 'DEGRADED 才激活门禁')
})

test('7. DEGRADED 收到用户授权的 L3 恢复轮（recoveryMet:true）→ RECOVERING，门禁暂停', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  makeDegraded(stateMachine, T0)
  assert.equal(stateMachine.gateActive(ROUTE_A), true)
  const transition = stateMachine.recordRound(round(T0 + 3000, { level: 3, recoveryMet: true }))
  assert.ok(transition)
  assert.equal(transition.from, 'DEGRADED')
  assert.equal(transition.to, 'RECOVERING')
  assert.equal(transition.reason, 'L3_RECOVERY_AUTHORIZED')
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'RECOVERING')
  assert.equal(snapshot.recoveringSince, T0 + 3000)
  assert.equal(snapshot.degradedAt, T0 + 2000, '恢复期内保留原降级证据')
  assert.equal(stateMachine.gateActive(ROUTE_A), false, 'RECOVERING 暂停门禁')
})

test('8. RECOVERING 后续连续两轮 L1 PASS → HEALTHY，并解除降级记录', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  makeRecovering(stateMachine, T0)
  const first = stateMachine.recordRound(round(T0 + 4000))
  assert.equal(first, undefined)
  const second = stateMachine.recordRound(round(T0 + 5000))
  assert.ok(second)
  assert.equal(second.from, 'RECOVERING')
  assert.equal(second.to, 'HEALTHY')
  assert.equal(second.reason, 'RECOVERY_L1_X2')
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'HEALTHY')
  assert.equal(snapshot.degradedAt, undefined)
  assert.equal(snapshot.degradedEvidence, undefined)
  assert.equal(snapshot.recoveringSince, undefined)
  assert.equal(stateMachine.gateActive(ROUTE_A), false)
})

test('9. RECOVERING 收到有效 L1 FAIL → DEGRADED（保留原降级证据）', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  makeRecovering(stateMachine, T0)
  const transition = stateMachine.recordRound(round(T0 + 4000, { verdict: 'FAIL', l0SignalCleared: false }))
  assert.ok(transition)
  assert.equal(transition.from, 'RECOVERING')
  assert.equal(transition.to, 'DEGRADED')
  assert.equal(transition.reason, 'L1_FAIL_RECOVERY')
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'DEGRADED')
  assert.equal(snapshot.degradedAt, T0 + 2000)
  assert.equal(snapshot.recoveringSince, undefined)
  assert.equal(stateMachine.gateActive(ROUTE_A), true)
})

test('10. INCONCLUSIVE 不改变状态但清空两个 streak', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  stateMachine.recordRound(round(T0))
  assert.equal(routeOrFail(stateMachine, ROUTE_A).passStreak, 1)
  const transition = stateMachine.recordRound(round(T0 + 1000, { verdict: 'INCONCLUSIVE' }))
  assert.equal(transition, undefined, '1/2 对不构成转移证据')
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'HEALTHY')
  assert.equal(snapshot.passStreak, 0)
  assert.equal(snapshot.failStreak, 0)
  // 之后一次 FAIL 只算 1 次失败。
  stateMachine.recordRound(round(T0 + 2000, { verdict: 'FAIL' }))
  assert.equal(routeOrFail(stateMachine, ROUTE_A).failStreak, 1)
})

test('11. TECHNICAL_FAILURE 只记审计，不动状态也不动 streak', async (t) => {
  const dir = await tempDir(t)
  const stateMachine = await machine(dir)
  stateMachine.recordRound(round(T0))
  const transition = stateMachine.recordRound(round(T0 + 1000, { verdict: 'TECHNICAL_FAILURE' }))
  assert.equal(transition, undefined)
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.state, 'HEALTHY')
  assert.equal(snapshot.passStreak, 1)
  assert.equal(snapshot.failStreak, 0)
  assert.equal(snapshot.rounds.length, 2)
  assert.equal(snapshot.rounds[1]?.verdict, 'TECHNICAL_FAILURE')
  await stateMachine.flush()
  // 技术失败同样要能被重放，且重放后不改变状态与 streak。
  const reloaded = new StateMachine(new JsonlFile(join(dir, 'state.jsonl')))
  await reloaded.load()
  const replay = routeOrFail(reloaded, ROUTE_A)
  assert.equal(replay.state, 'HEALTHY')
  assert.equal(replay.passStreak, 1)
  assert.equal(replay.rounds.length, 2)
})

test('12. 基准 30 天到期 → UNKNOWN；DEGRADED / RECOVERING 不因到期改变', async (t) => {
  const dir = await tempDir(t)
  const stateMachine = await machine(dir)
  // A：HEALTHY，基准在 T0。
  stateMachine.recordRound(roundOf(META_A, T0))
  // B：DEGRADED。
  stateMachine.recordRound(roundOf(META_B, T0))
  stateMachine.recordRound(roundOf(META_B, T0 + 1000, { verdict: 'FAIL' }))
  stateMachine.recordRound(roundOf(META_B, T0 + 2000, { level: 2, confirmed: true }))
  // C：RECOVERING。
  stateMachine.recordRound(roundOf(META_C, T0))
  stateMachine.recordRound(roundOf(META_C, T0 + 1000, { verdict: 'FAIL' }))
  stateMachine.recordRound(roundOf(META_C, T0 + 2000, { level: 2, confirmed: true }))
  stateMachine.recordRound(roundOf(META_C, T0 + 3000, { level: 3, recoveryMet: true }))
  assert.equal(routeOrFail(stateMachine, ROUTE_B).state, 'DEGRADED')
  assert.equal(routeOrFail(stateMachine, ROUTE_C).state, 'RECOVERING')

  const transitions = stateMachine.expireBaselines(T0 + BASELINE_TTL_MS + 1)
  assert.equal(transitions.length, 1, '只有 HEALTHY 那条路由到期')
  assert.equal(transitions[0]?.routeKey, ROUTE_A)
  assert.equal(transitions[0]?.reason, 'BASELINE_EXPIRED')
  assert.equal(transitions[0]?.to, 'UNKNOWN')
  assert.equal(routeOrFail(stateMachine, ROUTE_A).state, 'UNKNOWN')
  assert.equal(routeOrFail(stateMachine, ROUTE_A).lastBaselineAt, undefined)
  assert.equal(routeOrFail(stateMachine, ROUTE_B).state, 'DEGRADED', '到期不得解除降级')
  assert.equal(routeOrFail(stateMachine, ROUTE_C).state, 'RECOVERING', '复核未完成不算恢复成功')
  await stateMachine.flush()
  // 重放后仍然如此。
  const reloaded = new StateMachine(new JsonlFile(join(dir, 'state.jsonl')))
  await reloaded.load()
  assert.equal(reloaded.route(ROUTE_A)?.state, 'UNKNOWN')
  assert.equal(reloaded.route(ROUTE_B)?.state, 'DEGRADED')
  assert.equal(reloaded.route(ROUTE_C)?.state, 'RECOVERING')
})

test('13. baselineComparable:false → CONFIG_INCOMPARABLE → UNKNOWN；降级路由不受影响', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  stateMachine.recordRound(round(T0))
  const transition = stateMachine.recordRound(round(T0 + 1000, { baselineComparable: false }))
  assert.ok(transition)
  assert.equal(transition.from, 'HEALTHY')
  assert.equal(transition.to, 'UNKNOWN')
  assert.equal(transition.reason, 'CONFIG_INCOMPARABLE')
  assert.equal(routeOrFail(stateMachine, ROUTE_A).lastBaselineAt, undefined)

  // 换路/换配置不得解除已有降级记录。
  stateMachine.recordRound(roundOf(META_B, T0))
  stateMachine.recordRound(roundOf(META_B, T0 + 1000, { verdict: 'FAIL' }))
  stateMachine.recordRound(roundOf(META_B, T0 + 2000, { level: 2, confirmed: true }))
  const unchanged = stateMachine.recordRound(roundOf(META_B, T0 + 3000, { baselineComparable: false }))
  assert.equal(unchanged, undefined)
  assert.equal(routeOrFail(stateMachine, ROUTE_B).state, 'DEGRADED')
})

test('14. 重放：新实例 load() 后状态、streak、统计与旧实例一致', async (t) => {
  const dir = await tempDir(t)
  const first = await machine(dir)
  first.recordRound(roundOf(META_A, T0))
  first.recordRound(roundOf(META_A, T0 + 1000, { verdict: 'FAIL' }))
  first.recordRound(roundOf(META_A, T0 + 2000, { level: 2, confirmed: true }))
  first.recordRound(roundOf(META_B, T0))
  first.recordModelSignal({ ...META_C, now: T0 + 5000 })
  await first.flush()
  const expected = first.stats()
  const expectedA = routeOrFail(first, ROUTE_A)
  const expectedB = routeOrFail(first, ROUTE_B)

  const second = new StateMachine(new JsonlFile(join(dir, 'state.jsonl')))
  const loaded = await second.load()
  assert.equal(loaded.corruptAt, undefined)
  assert.equal(loaded.routes, 3)
  assert.deepEqual(second.stats().byState, expected.byState)
  assert.equal(second.stats().transitions, expected.transitions)
  assert.equal(second.stats().pendingL2, expected.pendingL2)
  const replayA = routeOrFail(second, ROUTE_A)
  assert.equal(replayA.state, expectedA.state)
  assert.equal(replayA.degradedAt, expectedA.degradedAt)
  assert.equal(replayA.passStreak, expectedA.passStreak)
  assert.equal(routeOrFail(second, ROUTE_B).state, expectedB.state)
  assert.equal(routeOrFail(second, ROUTE_B).passStreak, expectedB.passStreak)
  assert.equal(routeOrFail(second, ROUTE_C).state, 'SUSPECT')
})

test('15. 待办 L2 48 小时过期 → expirePendingL2 产出记录并清掉待办', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  stateMachine.recordRound(round(T0, { verdict: 'FAIL' }))
  assert.ok(routeOrFail(stateMachine, ROUTE_A).pendingL2)
  assert.equal(stateMachine.expirePendingL2(T0 + 60 * 60 * 1000).length, 0, '1 小时内不过期')
  const transitions = stateMachine.expirePendingL2(T0 + PENDING_L2_TTL_MS + 1)
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0]?.routeKey, ROUTE_A)
  assert.equal(transitions[0]?.reason, 'L2_PENDING_EXPIRED')
  assert.equal(transitions[0]?.from, 'SUSPECT')
  assert.equal(transitions[0]?.to, 'SUSPECT', '过期只清待办，不凭空制造降级/恢复')
  const snapshot = routeOrFail(stateMachine, ROUTE_A)
  assert.equal(snapshot.pendingL2, undefined)
  assert.equal(snapshot.state, 'SUSPECT')
  assert.equal(stateMachine.stats().pendingL2, 0)
})

test('16. gateActive：只有 DEGRADED 为 true；HEALTHY/SUSPECT/RECOVERING 为 false', async (t) => {
  const stateMachine = await machine(await tempDir(t))
  stateMachine.recordRound(roundOf(META_A, T0))
  stateMachine.recordRound(roundOf(META_D, T0, { verdict: 'FAIL' }))
  stateMachine.recordRound(roundOf(META_B, T0))
  stateMachine.recordRound(roundOf(META_B, T0 + 1000, { verdict: 'FAIL' }))
  stateMachine.recordRound(roundOf(META_B, T0 + 2000, { level: 2, confirmed: true }))
  stateMachine.recordRound(roundOf(META_C, T0))
  stateMachine.recordRound(roundOf(META_C, T0 + 1000, { verdict: 'FAIL' }))
  stateMachine.recordRound(roundOf(META_C, T0 + 2000, { level: 2, confirmed: true }))
  stateMachine.recordRound(roundOf(META_C, T0 + 3000, { level: 3, recoveryMet: true }))
  assert.equal(routeOrFail(stateMachine, ROUTE_A).state, 'HEALTHY')
  assert.equal(routeOrFail(stateMachine, ROUTE_D).state, 'SUSPECT')
  assert.equal(routeOrFail(stateMachine, ROUTE_B).state, 'DEGRADED')
  assert.equal(routeOrFail(stateMachine, ROUTE_C).state, 'RECOVERING')
  assert.equal(stateMachine.gateActive(ROUTE_A), false)
  assert.equal(stateMachine.gateActive(ROUTE_D), false)
  assert.equal(stateMachine.gateActive(ROUTE_B), true)
  assert.equal(stateMachine.gateActive(ROUTE_C), false)
  assert.equal(stateMachine.gateActive('never-seen'), false)
})

test('17. 新路由始于 UNKNOWN，且旧 routeKey 的 DEGRADED 记录不被删除', async (t) => {
  const dir = await tempDir(t)
  const stateMachine = await machine(dir)
  makeDegraded(stateMachine, T0)
  assert.equal(routeOrFail(stateMachine, ROUTE_A).state, 'DEGRADED')
  // 新路由出现（此前从未路由 ROUTE_D）。
  assert.equal(stateMachine.route(ROUTE_D), undefined)
  stateMachine.recordModelSignal({ ...META_D, now: T0 + 4000 })
  assert.equal(routeOrFail(stateMachine, ROUTE_D).state, 'SUSPECT')
  assert.equal(stateMachine.routes().length, 2)
  assert.equal(routeOrFail(stateMachine, ROUTE_A).state, 'DEGRADED', '旧降级记录必须保留')
  assert.equal(stateMachine.stats().byState.DEGRADED, 1)
  await stateMachine.flush()
  const reloaded = new StateMachine(new JsonlFile(join(dir, 'state.jsonl')))
  await reloaded.load()
  assert.equal(reloaded.route(ROUTE_A)?.state, 'DEGRADED')
  assert.equal(reloaded.routes().length, 2)
})

test('18. 中间损坏：load() 报 corruptAt，flush() 抛 MQG_STATE_CORRUPT（不按空白状态继续）', async (t) => {  const dir = await tempDir(t)
  const file = join(dir, 'state.jsonl')
  const snapshotRecord = {
    kind: 'route-snapshot',
    v: 1,
    t: T0,
    routeKey: ROUTE_A,
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'medium',
    state: 'HEALTHY',
    passStreak: 1,
    failStreak: 0,
    lastBaselineAt: T0,
    modelSignalActive: false,
    rounds: [],
  }
  // 第 2 行是坏行（不是末尾半行），属于"中间损坏"。
  await writeFile(
    file,
    `${JSON.stringify(snapshotRecord)}\nTHIS-IS-NOT-JSON\n${JSON.stringify(snapshotRecord)}\n`,
    'utf8',
  )
  const stateMachine = new StateMachine(new JsonlFile(file))
  const loaded = await stateMachine.load()
  assert.equal(loaded.corruptAt, 2)
  assert.equal(stateMachine.corrupt, true)
  // 内存仍可更新（规格：recordRound 仍可更新内存，但 flush 必须抛错）。
  stateMachine.recordRound(round(T0 + 1000, { verdict: 'FAIL' }))
  assert.equal(routeOrFail(stateMachine, ROUTE_A).state, 'SUSPECT')
  await assert.rejects(
    () => stateMachine.flush(),
    (error: unknown) => {
      const candidate = error as { code?: string; message?: string }
      assert.equal(candidate.code, 'MQG_STATE_CORRUPT')
      assert.match(candidate.message ?? '', /MQG_STATE_CORRUPT/)
      return true
    },
  )
})

test('19. compactJsonl：原子压缩、整文件替换、不留临时文件、空文件与缺失文件都能处理', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'state.jsonl')
  const lines: string[] = []
  for (let index = 0; index < 5; index += 1) lines.push(JSON.stringify({ kind: 'probe', i: index }))
  await writeFile(file, `${lines.join('\n')}\n`, 'utf8')
  const compacted = await compactJsonl(file, (record) => (record as { i?: number }).i !== undefined && (record as { i: number }).i >= 3)
  assert.deepEqual(compacted, { before: 5, after: 2, written: 2 })
  const text = await readFile(file, 'utf8')
  const kept = text.trimEnd().split('\n').map((line) => JSON.parse(line) as { i: number })
  assert.equal(kept.length, 2)
  assert.deepEqual(
    kept.map((record) => record.i),
    [3, 4],
  )
  // 同目录随机后缀临时文件必须已被 rename 消耗；锁文件也必须释放。
  assert.deepEqual(await readdir(dir), ['state.jsonl'])
  // 压缩后仍可继续追加。
  const jsonl = new JsonlFile(file)
  await jsonl.append({ kind: 'probe', i: 9 })
  assert.equal((await jsonl.readAll()).records.length, 3)

  // 空文件：不写盘、不报错。
  const emptyFile = join(dir, 'empty.jsonl')
  await writeFile(emptyFile, '', 'utf8')
  assert.deepEqual(await compactJsonl(emptyFile, () => true), { before: 0, after: 0, written: 0 })
  assert.equal(await readFile(emptyFile, 'utf8'), '')
  // 不存在的文件：同样安全，且不会凭空创建。
  const missingFile = join(dir, 'missing.jsonl')
  assert.deepEqual(await compactJsonl(missingFile, () => true), { before: 0, after: 0, written: 0 })
  assert.deepEqual((await readdir(dir)).sort(), ['empty.jsonl', 'state.jsonl'])
})

test('20. quarantineJsonl：返回诊断描述对象、不写旁路文件（不新增数据源）', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'state.jsonl')
  const content = `${JSON.stringify({ kind: 'route-snapshot' })}\nBROKEN\n`
  await writeFile(file, content, 'utf8')
  const info = await quarantineJsonl(file, { reason: 'mid-file-corrupt', line: 2 })
  assert.equal(info.file, 'state.jsonl')
  assert.equal(info.reason, 'mid-file-corrupt')
  assert.equal(info.line, 2)
  assert.equal(info.bytes, Buffer.byteLength(content, 'utf8'))
  assert.equal(info.sha256, createHash('sha256').update(content, 'utf8').digest('hex'))
  assert.ok(info.t > 0)
  // 关键：不产生任何旁路/隔离文件，目录里仍然只有原来那一份。
  assert.deepEqual(await readdir(dir), ['state.jsonl'])
  assert.equal(await readFile(file, 'utf8'), content, 'quarantine 只读，不能改文件')
})
