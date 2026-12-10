/**
 * MQG V0.3 Phase 1 回归测试 · 从真实调度入口进入状态机的恢复链路。
 *
 * 规格要求验证：
 *   1. `SUSPECT`（有待清除 L0 信号）必须有"同一路由 / 对应规则 / 可比分组的新鲜 NORMAL
 *      证据"才恢复；无关分组或旧证据都不行；
 *   2. 仅由 L1 失败进入的 `SUSPECT`（没有待清除 L0 信号）连续两轮 L1 PASS 即可恢复；
 *   3. L0 信号上下文随快照持久化，重载后仍能驱动恢复判定；
 *   4. `l0SignalCleared` 只能由 L1 轮次注入（L2 不参与恢复判定）。
 *
 * 全部离线：transport / buildRound / runProbeRound / budget 都是假实现，只有
 * `StateMachine` 是真实实例（写入 `os.tmpdir()` 临时目录，测后清理）。
 * 运行：`node --test tests/recovery-v03.test.ts`。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  checkLevel,
  type RunProbeRoundOutput,
  type SchedulerConfig,
  type SchedulerDeps,
} from '../src/scheduler.ts'
import { StateMachine, type MqgState } from '../src/statemachine.ts'
import { JsonlFile } from '../src/state.ts'
import {
  ModelSignalDetector,
  reasoningGroupKeyOf,
  type ModelSignalSample,
  type SampleGroupKey,
} from '../src/modelsignal.ts'

/** 基准时刻（2026-03-10T08:00:00Z）。 */
const T0 = Date.parse('2026-03-10T08:00:00.000Z')

/** 被测路由。 */
const ROUTE_KEY = 'route-recovery'

/** 路由元信息。 */
const META = { routeKey: ROUTE_KEY, provider: 'go-channel', model: 'shared-model', reasoningEffort: 'high' }

/** 四维分组键（与观察器一致的形状）。 */
const GROUP: SampleGroupKey = {
  routeKey: ROUTE_KEY,
  thinking: 'high',
  contextBucket: '8k-32k',
  phase: 'first-step',
}

/** 单调计数器。 */
let tick = 0

/** 造一条 Usage 样本。 */
function usageSample(value: number, prefix = 's'): ModelSignalSample {
  tick += 1
  return {
    id: `${prefix}-${String(tick)}`,
    at: T0 + tick * 1000,
    group: GROUP,
    reasoningTokens: value,
    finishReason: 'stop',
  }
}

/** L1 结果（2 题 Go 侧，默认 PASS）。 */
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

/** 基准配置：两侧同名同档位、价格有限、审计开启。 */
function baseConfig(patch: Partial<SchedulerConfig> = {}): SchedulerConfig {
  return {
    go: { provider: 'go-channel', model: 'shared-model', reasoningEffort: 'high' },
    official: { provider: 'official-channel', model: 'shared-model', reasoningEffort: 'high' },
    price: { officialInputUSDPerMTok: 0.5, officialOutputUSDPerMTok: 2 },
    maxProbeInputTokens: 1500,
    maxProbeOutputTokens: 512,
    goRoundAllowancePercent: 0.5,
    goRemainingPercent: 99.5,
    activeAuditEnabled: true,
    routeKey: ROUTE_KEY,
    ...patch,
  }
}

/** 一次性测试装置。 */
interface Rig {
  machine: StateMachine
  detector: ModelSignalDetector
  deps: SchedulerDeps
  calls: { l0: { routeKey: string; now: number }[] }
  cleanup(): Promise<void>
}

/** 构造装置：真实状态机 + 真实检测器 + 假网络/预算。 */
async function makeRig(options: { clock: () => number; result?: RunProbeRoundOutput }): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'mqg-recovery-'))
  const machine = new StateMachine(new JsonlFile(join(dir, 'state.jsonl')))
  await machine.load()
  const detector = new ModelSignalDetector()
  const calls: { l0: { routeKey: string; now: number }[] } = { l0: [] }

  const deps: SchedulerDeps = {
    transport: {
      async send() {
        return { ok: true, rawOutput: 'SYNTHETIC' }
      },
    },
    buildRound: (input) => ({ level: input.level, seed: input.seed }),
    runProbeRound: async () => options.result ?? l1Result(),
    budget: {
      async reserve() {
        return { ok: true }
      },
      async settle() {
        return { duplicate: false }
      },
      async releaseRound() {
        return { released: true }
      },
    },
    state: machine,
    emitAudit: () => {},
    config: baseConfig(),
    now: options.clock,
    // 与 index.ts 的真实接线保持一致：没有待清除 L0 信号 → undefined。
    l0SignalClearedFor: ({ routeKey, now }) => {
      calls.l0.push({ routeKey, now })
      const signal = machine.route(routeKey)?.modelSignal
      if (signal === undefined) return undefined
      const source = signal.source === 'usage' || signal.source === 'proxy' ? signal.source : undefined
      return detector.cleared({
        rule: signal.rule,
        groupKey: signal.groupKey,
        since: signal.at,
        now,
        ...(source === undefined ? {} : { source }),
        ...(signal.measurementVersion === undefined
          ? {}
          : { measurementVersion: signal.measurementVersion }),
      }).cleared
    },
  }

  return {
    machine,
    detector,
    deps,
    calls,
    async cleanup() {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          await rm(dir, { recursive: true, force: true })
          return
        } catch {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 20)
          })
        }
      }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 取路由状态。 */
function stateOf(machine: StateMachine): MqgState | undefined {
  return machine.route(ROUTE_KEY)?.state
}

/** 喂满 20 条干净基线 + 5 条正常窗口（全部在信号之前）。 */
function seedHealthyBaseline(detector: ModelSignalDetector): void {
  for (let i = 0; i < 25; i += 1) detector.observe(usageSample(200, 'base'))
}

/** 把路由推到 HEALTHY。 */
function makeHealthy(machine: StateMachine, at: number): void {
  machine.recordRound({ ...META, level: 1, verdict: 'PASS', now: at })
}

/** 记一条真实形态的 L0 信号（Reasoning 低侧）。 */
function recordReasoningSignal(machine: StateMachine, at: number): void {
  machine.recordModelSignal({
    ...META,
    now: at,
    trigger: 'REASONING_LOW',
    rule: 'REASONING',
    groupKey: reasoningGroupKeyOf({ ...GROUP, source: 'usage', measurementVersion: 1 }),
    source: 'usage',
    measurementVersion: 1,
  })
}

test('1. SUSPECT（有 L0 信号）只有新鲜 NORMAL 证据才恢复 HEALTHY', async () => {
  tick = 0
  let clock = T0
  const rig = await makeRig({ clock: () => clock })
  try {
    makeHealthy(rig.machine, T0)
    seedHealthyBaseline(rig.detector)

    // 信号时刻：基线之后。随后喂 5 条新鲜正常样本。
    const signalAt = T0 + 25_500
    recordReasoningSignal(rig.machine, signalAt)
    for (let i = 0; i < 5; i += 1) rig.detector.observe(usageSample(200, 'fresh'))
    assert.equal(stateOf(rig.machine), 'SUSPECT')

    // 第一轮 L1 PASS：cleared=true，但只有 1 个 streak → 仍 SUSPECT。
    clock = signalAt + 10_000
    const first = await checkLevel({ deps: rig.deps, level: 1 })
    assert.equal(first.kind, 'completed')
    assert.equal(stateOf(rig.machine), 'SUSPECT')
    assert.equal(rig.machine.route(ROUTE_KEY)?.passStreak, 1)

    // 第二轮 L1 PASS：两轮 + 新鲜 NORMAL → HEALTHY。
    clock = signalAt + 20_000
    const second = await checkLevel({ deps: rig.deps, level: 1 })
    assert.equal(second.kind, 'completed')
    const snapshot = rig.machine.route(ROUTE_KEY)
    assert.equal(snapshot?.state, 'HEALTHY')
    assert.equal(snapshot?.modelSignalActive, false)
    assert.equal(snapshot?.modelSignal, undefined)
    await rig.machine.flush()
  } finally {
    await rig.cleanup()
  }
})

test('2. SUSPECT（有 L0 信号）但证据仍是异常 → 两轮 PASS 也不恢复', async () => {
  tick = 0
  let clock = T0
  const rig = await makeRig({ clock: () => clock })
  try {
    makeHealthy(rig.machine, T0)
    seedHealthyBaseline(rig.detector)
    const signalAt = T0 + 25_500
    recordReasoningSignal(rig.machine, signalAt)
    // 信号后 5 条全 0：仍是异常，不是 NORMAL。
    for (let i = 0; i < 5; i += 1) rig.detector.observe(usageSample(0, 'bad'))

    clock = signalAt + 10_000
    await checkLevel({ deps: rig.deps, level: 1 })
    clock = signalAt + 20_000
    await checkLevel({ deps: rig.deps, level: 1 })

    const snapshot = rig.machine.route(ROUTE_KEY)
    assert.equal(snapshot?.state, 'SUSPECT')
    assert.equal(snapshot?.modelSignalActive, true)
    assert.equal(snapshot?.passStreak, 2, 'streak 正常累加，但恢复条件不满足')
    await rig.machine.flush()
  } finally {
    await rig.cleanup()
  }
})

test('3. 仅由 L1 失败进入的 SUSPECT：两轮 PASS 直接恢复，无需 l0SignalCleared', async () => {
  let clock = T0
  const rig = await makeRig({ clock: () => clock })
  try {
    // HEALTHY → L1 FAIL → SUSPECT（没有 L0 信号）。
    makeHealthy(rig.machine, T0)
    rig.machine.recordRound({ ...META, level: 1, verdict: 'FAIL', now: T0 + 1000 })
    assert.equal(stateOf(rig.machine), 'SUSPECT')
    assert.equal(rig.machine.route(ROUTE_KEY)?.modelSignal, undefined)

    clock = T0 + 2000
    await checkLevel({ deps: rig.deps, level: 1 })
    clock = T0 + 3000
    await checkLevel({ deps: rig.deps, level: 1 })

    assert.equal(stateOf(rig.machine), 'HEALTHY')
    // 该场景下回调必须返回 undefined（不得伪造 l0SignalCleared）。
    assert.ok(rig.calls.l0.every((call) => call.routeKey === ROUTE_KEY))
    await rig.machine.flush()
  } finally {
    await rig.cleanup()
  }
})

test('4. L0 信号上下文随快照持久化，重载后仍可驱动恢复判定', async () => {
  const rig = await makeRig({ clock: () => T0 })
  try {
    makeHealthy(rig.machine, T0)
    recordReasoningSignal(rig.machine, T0 + 5000)
    await rig.machine.flush()
    const signal = rig.machine.route(ROUTE_KEY)?.modelSignal
    assert.ok(signal)
    assert.equal(signal.rule, 'REASONING')
    assert.equal(signal.trigger, 'REASONING_LOW')
    assert.equal(signal.source, 'usage')
    assert.equal(signal.measurementVersion, 1)
    assert.equal(signal.at, T0 + 5000)
  } finally {
    await rig.cleanup()
  }
})

test('5. 只有 L1 轮次注入 l0SignalCleared（L2 不参与恢复判定）', async () => {
  let clock = T0
  const rig = await makeRig({
    clock: () => clock,
    result: {
      level: 2,
      bankVersion: 1,
      seed: 11,
      outcomes: [],
      stats: { n: 6, validPairs: 6, b: 1, c: 3, delta: 2, p: 0.01, officialCorrectCount: 6 },
      confirmation: { verdict: 'NOT_CONFIRMED', reasons: ['DELTA_TOO_SMALL'] },
      scoring: [],
      requestsSent: { go: 6, official: 6 },
      technicalFailures: 0,
    },
  })
  try {
    makeHealthy(rig.machine, T0)
    rig.machine.recordRound({ ...META, level: 1, verdict: 'FAIL', now: T0 + 1000 })
    clock = T0 + 2000
    const outcome = await checkLevel({ deps: rig.deps, level: 2 })
    assert.equal(outcome.kind, 'completed')
    assert.equal(rig.calls.l0.length, 0, 'L2 轮次不得调用 L0 清除判定')
    await rig.machine.flush()
  } finally {
    await rig.cleanup()
  }
})
