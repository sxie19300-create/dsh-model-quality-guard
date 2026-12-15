/**
 * MQG V0.3 Phase 1 回归测试 · L0 模型信号（`src/modelsignal.ts`）。
 *
 * 覆盖规格要求的 8 组新行为：
 *   1. 有效基线只有 1–19 条 → INCONCLUSIVE（不是 NORMAL）
 *   2. 基准 = 同源同版本的有效 Reasoning 样本，窗口缺失不计入
 *   3. 超过最大回溯跨度 → UNAVAILABLE（过期不是正常）
 *   4. 冻结期 / 明显异常窗口的样本不得晋升为健康基准；恢复后解冻
 *   5. Usage / Proxy 双轨基线互不污染
 *   6. 截断三分类（配置导致 / 异常截断 / 归因不明）
 *   7. 启动期非法配置被拒绝
 *   8. 恢复判定只接受"同一规则 + 可比分组 + 新鲜"的 NORMAL 证据
 *
 * 全部纯内存、离线、不发请求。运行：`node --test tests/modelsignal-v03.test.ts`。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ModelSignalConfigError,
  ModelSignalDetector,
  groupKeyOf,
  reasoningGroupKeyOf,
  type ModelSignalConfigOverrides,
  type ModelSignalSample,
  type SampleGroupKey,
} from '../src/modelsignal.ts'

/** 基准时刻（2026-03-10T08:00:00Z）。 */
const T0 = Date.parse('2026-03-10T08:00:00.000Z')

/** 默认分组键。 */
const GROUP: SampleGroupKey = {
  routeKey: 'provider/model',
  thinking: 'high',
  contextBucket: '8k-32k',
  phase: 'first-step',
}

/** 单调计数器：保证 `at` 递增且 id 不撞。 */
let tick = 0

/** 造 Usage 样本；`value === undefined` 表示本次没有 reasoning 字段。 */
function usageSample(
  id: string,
  value: number | undefined,
  patch: Partial<ModelSignalSample> = {},
  group: SampleGroupKey = GROUP,
): ModelSignalSample {
  tick += 1
  const sample: ModelSignalSample = { id, at: T0 + tick * 1000, group, ...patch }
  if (value !== undefined) sample.reasoningTokens = value
  return sample
}

/** 造 Proxy 样本（显式 measurement；本阶段只用于证明双轨隔离）。 */
function proxySample(id: string, bytes: number, group: SampleGroupKey = GROUP): ModelSignalSample {
  tick += 1
  return {
    id,
    at: T0 + tick * 1000,
    group,
    measurement: { source: 'proxy', unit: 'utf8_bytes', value: bytes, measurementVersion: 1 },
  }
}

/** 取该组 Usage 轨道的评估结果。 */
function usageAssessment(detector: ModelSignalDetector, group: SampleGroupKey = GROUP, now = T0 + 3600_000) {
  const assessment = detector.assess(group, now)
  const found = assessment.reasoning.find((item) => item.source === 'usage')
  assert.ok(found, 'Usage 轨道评估必须存在')
  return found
}

/* ------------------------------- 1~3 ---------------------------------- */

test('1. 有效基线只有 1–19 条 → INCONCLUSIVE / insufficient-baseline（不是 NORMAL）', () => {
  for (let baseline = 1; baseline <= 19; baseline += 1) {
    const detector = new ModelSignalDetector()
    for (let i = 0; i < baseline; i += 1) detector.observe(usageSample(`b-${String(baseline)}-${String(i)}`, 200))
    for (let i = 0; i < 5; i += 1) detector.observe(usageSample(`w-${String(baseline)}-${String(i)}`, 200))
    const assessment = usageAssessment(detector)
    assert.equal(assessment.class, 'INCONCLUSIVE', `baseline=${String(baseline)} 不能是 NORMAL`)
    assert.equal(assessment.reason, 'insufficient-baseline')
    assert.equal(assessment.baselineSamples, baseline)
  }
})

test('2. 20 条有效基线 + 完整正常窗口 → NORMAL；基线数只数同源有效样本', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 20; i += 1) detector.observe(usageSample(`b-${String(i)}`, 200))
  for (let i = 0; i < 5; i += 1) detector.observe(usageSample(`w-${String(i)}`, 200))
  const assessment = usageAssessment(detector)
  assert.equal(assessment.class, 'NORMAL')
  assert.equal(assessment.baselineSamples, 20)
  assert.equal(assessment.windowSize, 5)
  assert.equal(assessment.baselineMedian, 200)
})

test('3. 窗口里缺测量（缺失 ≠ 0）→ INCONCLUSIVE / window-incomplete', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 22; i += 1) detector.observe(usageSample(`b-${String(i)}`, 200))
  for (let i = 0; i < 3; i += 1) detector.observe(usageSample(`m-${String(i)}`, undefined, { outputTokens: 10 }))
  const assessment = usageAssessment(detector)
  assert.equal(assessment.class, 'INCONCLUSIVE')
  assert.equal(assessment.reason, 'window-incomplete')
  assert.equal(assessment.baselineSamples, 20)
  assert.equal(assessment.windowSize, 2, '窗口只有 2 条有效测量')
})

test('4. 超过最大回溯跨度 → UNAVAILABLE / expired-samples（过期不是正常）', () => {
  tick = 0
  const detector = new ModelSignalDetector({ maxLookbackMs: 60_000 })
  for (let i = 0; i < 25; i += 1) detector.observe(usageSample(`old-${String(i)}`, 200))
  // now 已超出跨度：样本既不进窗口也不进基准。
  const assessment = usageAssessment(detector, GROUP, T0 + 10 * 60_000)
  assert.equal(assessment.class, 'UNAVAILABLE')
  assert.equal(assessment.reason, 'expired-samples')
  const status = detector.status(T0 + 10 * 60_000)
  assert.equal(status.usage.available, false)
  assert.equal(status.usage.reason, 'NO_FRESH_SAMPLES')
  assert.equal(status.usage.observed, 25, '仍然如实记录"历史上观测到 25 条"')
})

test('5. 从没上报 reasoning 字段 → UNAVAILABLE / NO_MEASUREMENT（绝不拿 output 冒充）', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 25; i += 1) {
    detector.observe(usageSample(`nr-${String(i)}`, undefined, { outputTokens: 120 }))
  }
  assert.deepEqual(detector.evaluate(GROUP, T0 + 3600_000), {
    kind: 'none',
    reason: 'no-reasoning-field',
  })
  const status = detector.status()
  assert.equal(status.usage.available, false)
  assert.equal(status.usage.reason, 'NO_MEASUREMENT')
  assert.equal(status.reasoningSignalAvailable, false)
  assert.equal(status.reasoningSignalReason, 'NO_REASONING_FIELD')
})

/* ------------------------------- 6~8 ---------------------------------- */

test('6. 冻结期样本永不晋升为健康基准；解冻后新样本可以晋升', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 25; i += 1) detector.observe(usageSample(`warm-${String(i)}`, 200))
  assert.equal(usageAssessment(detector).baselineSamples, 20)

  // 冻结期：样本进近期窗口，但 promotionAllowed=false → 不许晋升。
  for (let i = 0; i < 5; i += 1) {
    detector.observe(usageSample(`frozen-${String(i)}`, 200), { promotionAllowed: false })
  }
  for (let i = 0; i < 5; i += 1) {
    detector.observe(usageSample(`thawed-${String(i)}`, 200), { promotionAllowed: true })
  }
  const assessment = usageAssessment(detector)
  assert.equal(assessment.class, 'NORMAL')
  // 基线里应只有 25 条可晋升样本；5 条冻结样本永久排除（若被误晋升会是 30）。
  assert.equal(assessment.baselineSamples, 25)
})

test('7. 明显异常窗口里的命中样本不晋升为健康基准', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 20; i += 1) detector.observe(usageSample(`base-${String(i)}`, 200))
  // 异常窗口：3 条 0（低侧命中）→ 触发 ANOMALOUS。
  const verdicts = [0, 0, 0, 200, 200].map((value, i) => detector.observe(usageSample(`anom-${String(i)}`, value)))
  assert.ok(verdicts.some((verdict) => verdict.kind === 'MODEL_SIGNAL'), '异常窗口必须产生信号')
  // 再喂 5 条正常样本让异常窗口滑入历史：它们不得计入基线。
  for (let i = 0; i < 5; i += 1) detector.observe(usageSample(`after-${String(i)}`, 200))
  const assessment = usageAssessment(detector)
  // 可晋升基线 = 20（初始）+ 2（异常窗口里的两条正常） = 22；3 条 0 被永久排除。
  assert.equal(assessment.baselineSamples, 22)
  assert.equal(assessment.class, 'NORMAL')
})

test('8. Usage / Proxy 双轨基线互不污染', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 25; i += 1) detector.observe(usageSample(`u-${String(i)}`, 200))
  // 同一四维组里再喂 27 条 Proxy 样本（Proxy 窗口 = 7）：Proxy 不得污染 Usage 轨道。
  for (let i = 0; i < 27; i += 1) detector.observe(proxySample(`p-${String(i)}`, 1024))

  const group = detector.assess(GROUP, T0 + 3600_000)
  const usage = group.reasoning.find((item) => item.source === 'usage')
  const proxy = group.reasoning.find((item) => item.source === 'proxy')
  assert.ok(usage && proxy)
  // Usage 的近期窗口已被 Proxy 样本占满 → 只能诚实报"窗口不足"，绝不能用 Proxy 值。
  assert.equal(usage.class, 'INCONCLUSIVE')
  assert.equal(usage.reason, 'window-incomplete')
  assert.equal(usage.windowSize, 0)
  // Proxy 轨道独立成立。
  assert.equal(proxy.class, 'NORMAL')
  assert.equal(proxy.baselineSamples, 20)
  assert.equal(proxy.baselineMedian, 1024)

  const status = detector.status(T0 + 3600_000)
  assert.equal(status.usage.groups, 1)
  assert.equal(status.proxy.groups, 1)
  assert.equal(status.usage.readyGroups, 1)
  assert.equal(status.proxy.readyGroups, 1)
})

/* ------------------------------- 9 ------------------------------------ */

test('9a. 截断：输出顶到显式上限 → 配置诊断（不是能力异常）', () => {
  const group: SampleGroupKey = { ...GROUP, routeKey: 'trunc-config' }
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 7; i += 1) detector.observe(usageSample(`ok-${String(i)}`, 200, { finishReason: 'stop' }, group))
  for (let i = 0; i < 3; i += 1) {
    detector.observe(
      usageSample(`cut-${String(i)}`, 200, {
        finishReason: 'max-tokens',
        explicitMaxTokens: 512,
        outputTokens: 512,
      }, group),
    )
  }
  const verdict = detector.evaluate(group, T0 + 3600_000)
  assert.equal(verdict.kind, 'CONFIG_DIAGNOSIS')
  const assessment = detector.assess(group, T0 + 3600_000).truncation
  assert.equal(assessment.class, 'INCONCLUSIVE')
  assert.equal(assessment.attribution, 'config')
  assert.equal(assessment.configCausedCount, 3)
  assert.equal(assessment.anomalousCount, 0)
})

test('9b. 截断：没有任何显式上限却 max-tokens → ANOMALOUS / MODEL_SIGNAL', () => {
  const group: SampleGroupKey = { ...GROUP, routeKey: 'trunc-anomalous' }
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 7; i += 1) detector.observe(usageSample(`ok-${String(i)}`, 200, { finishReason: 'stop' }, group))
  for (let i = 0; i < 3; i += 1) {
    detector.observe(usageSample(`cut-${String(i)}`, 200, { finishReason: 'max-tokens' }, group))
  }
  const verdict = detector.evaluate(group, T0 + 3600_000)
  assert.equal(verdict.kind, 'MODEL_SIGNAL')
  if (verdict.kind !== 'MODEL_SIGNAL') return
  assert.equal(verdict.trigger, 'TRUNCATION')
  assert.equal(verdict.evidence.anomalousCount, 3)
  const assessment = detector.assess(group, T0 + 3600_000).truncation
  assert.equal(assessment.class, 'ANOMALOUS')
  assert.equal(assessment.attribution, 'anomalous')
})

test('9c. 截断：有显式上限但输出没顶到（无法证明是配置）→ 归因不明，不计入异常命中', () => {
  const group: SampleGroupKey = { ...GROUP, routeKey: 'trunc-unattributed' }
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 23; i += 1) detector.observe(usageSample(`ok-${String(i)}`, 200, { finishReason: 'stop' }, group))
  for (let i = 0; i < 3; i += 1) {
    detector.observe(
      usageSample(`cut-${String(i)}`, 200, {
        finishReason: 'max-tokens',
        explicitMaxTokens: 4096,
        outputTokens: 700,
      }, group),
    )
  }
  const verdict = detector.evaluate(group, T0 + 3600_000)
  assert.deepEqual(verdict, { kind: 'none', reason: 'within-band' })
  const assessment = detector.assess(group, T0 + 3600_000).truncation
  assert.equal(assessment.class, 'INCONCLUSIVE')
  assert.equal(assessment.attribution, 'unattributed')
  assert.equal(assessment.anomalousCount, 0)
  assert.equal(assessment.unattributedCount, 3)
})

test('9d. 截断：只有 2 条异常 → 未达阈值，不产生信号（也不谎报 NORMAL）', () => {
  const group: SampleGroupKey = { ...GROUP, routeKey: 'trunc-below' }
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 23; i += 1) detector.observe(usageSample(`ok-${String(i)}`, 200, { finishReason: 'stop' }, group))
  for (let i = 0; i < 2; i += 1) {
    detector.observe(usageSample(`cut-${String(i)}`, 200, { finishReason: 'max-tokens' }, group))
  }
  assert.deepEqual(detector.evaluate(group, T0 + 3600_000), { kind: 'none', reason: 'within-band' })
  const assessment = detector.assess(group, T0 + 3600_000).truncation
  assert.equal(assessment.class, 'INCONCLUSIVE')
  assert.equal(assessment.reason, 'insufficient-anomalies')
})

/* ------------------------------- 10 ----------------------------------- */

test('10. 启动期拒绝非法配置（Usage / Proxy 分别校验）', () => {
  const expectIssues = (overrides: ModelSignalConfigOverrides, issue: string): void => {
    try {
      new ModelSignalDetector(overrides)
      assert.fail(`配置本应被拒绝：${JSON.stringify(overrides)}`)
    } catch (error) {
      assert.ok(error instanceof ModelSignalConfigError, '必须抛 ModelSignalConfigError')
      assert.ok(
        error.issues.includes(issue),
        `issue 列表应包含 ${issue}，实际：${error.issues.join(',')}`,
      )
    }
  }
  expectIssues({ usage: { minHits: 9 } }, 'usage.minHits>evaluationWindow')
  expectIssues({ proxy: { minHits: 9 } }, 'proxy.minHits>evaluationWindow')
  expectIssues({ maxSamplesPerGroup: 20 }, 'maxSamplesPerGroup<usage.minBaselineSamples+evaluationWindow')
  expectIssues({ truncation: { hits: 11 } }, 'truncation.hits>truncation.window')
  expectIssues({ usage: { lowRatio: 1 } }, 'usage.lowRatio.out-of-range')
  expectIssues({ proxy: { lowRatio: 0 } }, 'proxy.lowRatio.out-of-range')
  expectIssues({ usage: { highRatio: 1 } }, 'usage.highRatio.out-of-range')
  expectIssues({ maxLookbackMs: 0 }, 'maxLookbackMs.not-finite-positive')
})

/* ------------------------------- 11 ----------------------------------- */

test('11. 恢复判定：只接受同一规则 + 可比分组 + 新鲜的 NORMAL 证据', () => {
  tick = 0
  const detector = new ModelSignalDetector()
  const signalAt = T0 + 25_500
  for (let i = 0; i < 25; i += 1) detector.observe(usageSample(`pre-${String(i)}`, 200))
  const groupKey = reasoningGroupKeyOf({
    ...GROUP,
    source: 'usage',
    measurementVersion: 1,
  })
  const beforeSignal = detector.cleared({
    rule: 'REASONING',
    groupKey,
    since: signalAt,
    now: signalAt,
    source: 'usage',
    measurementVersion: 1,
  })
  assert.equal(beforeSignal.cleared, false, '信号之后还没有样本 → 不能清除')

  // 喂 5 条信号之后的新鲜正常样本。
  for (let i = 0; i < 5; i += 1) detector.observe(usageSample(`post-${String(i)}`, 200))
  const cleared = detector.cleared({
    rule: 'REASONING',
    groupKey,
    since: signalAt,
    now: signalAt + 10_000,
    source: 'usage',
    measurementVersion: 1,
  })
  assert.equal(cleared.cleared, true)
  assert.equal(cleared.reason, 'fresh-normal')

  // 无关分组：即便它是一堆正常样本，也不能清除本组信号。
  const otherGroup: SampleGroupKey = { ...GROUP, routeKey: 'other/route' }
  for (let i = 0; i < 25; i += 1) detector.observe(usageSample(`other-${String(i)}`, 200, {}, otherGroup))
  const otherKey = reasoningGroupKeyOf({ ...otherGroup, source: 'usage', measurementVersion: 1 })
  assert.equal(
    detector.cleared({ rule: 'REASONING', groupKey: otherKey, since: signalAt, now: signalAt + 10_000, source: 'usage', measurementVersion: 1 })
      .cleared,
    true,
    '无关分组自身当然可以是正常（用于确认它确实正常）',
  )
  // 但用无关分组的键去清本组信号是不可能的：键不同 → group-missing。
  assert.equal(
    detector.cleared({ rule: 'REASONING', groupKey: 'not-a-real-group', since: signalAt, now: signalAt + 10_000 }).cleared,
    false,
  )
})

test('11b. 恢复判定：新鲜证据若仍异常 / 仍是旧窗口 → 不清除', () => {
  tick = 0
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 25; i += 1) detector.observe(usageSample(`pre-${String(i)}`, 200))
  const groupKey = reasoningGroupKeyOf({ ...GROUP, source: 'usage', measurementVersion: 1 })
  const signalAt = T0 + 25_500
  // 信号之后 5 条全 0 → 仍异常。
  for (let i = 0; i < 5; i += 1) detector.observe(usageSample(`bad-${String(i)}`, 0))
  const assessment = usageAssessment(detector, GROUP, signalAt + 10_000)
  assert.equal(assessment.class, 'ANOMALOUS')
  assert.equal(
    detector.cleared({ rule: 'REASONING', groupKey, since: signalAt, now: signalAt + 10_000, source: 'usage', measurementVersion: 1 })
      .cleared,
    false,
  )
})

test('11c. 恢复判定：截断信号需要截断窗口整体新鲜且 NORMAL', () => {
  tick = 0
  const group: SampleGroupKey = { ...GROUP, routeKey: 'trunc-clear' }
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 20; i += 1) detector.observe(usageSample(`pre-${String(i)}`, 200, { finishReason: 'stop' }, group))
  const signalAt = T0 + 20_500
  // 信号后 10 条全部正常 → 可清除。
  for (let i = 0; i < 10; i += 1) detector.observe(usageSample(`post-${String(i)}`, 200, { finishReason: 'stop' }, group))
  const now = signalAt + 20_000
  const clearance = detector.cleared({
    rule: 'TRUNCATION',
    groupKey: groupKeyOf(group),
    since: signalAt,
    now,
  })
  assert.equal(clearance.cleared, true)
})

/* ------------------------------- 12 ----------------------------------- */

test('12. 有界性：单组样本 ≤64、全局分组 ≤128；readyGroups 只数达标轨道', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 500; i += 1) detector.observe(usageSample(`one-${String(i)}`, 200))
  assert.ok(detector.status().samples <= 64)

  const many = new ModelSignalDetector()
  for (let i = 0; i < 500; i += 1) {
    many.observe(usageSample(`g-${String(i)}-0`, 200, {}, { ...GROUP, routeKey: `route/${String(i)}` }))
  }
  assert.ok(many.status().groups <= 128)

  const ready = new ModelSignalDetector()
  for (let i = 0; i < 25; i += 1) ready.observe(usageSample(`r-${String(i)}`, 200))
  assert.equal(ready.status(T0 + 3600_000).readyGroups, 1)
  assert.equal(ready.status(T0 + 3600_000).usage.readyGroups, 1)
  assert.equal(ready.status(T0 + 3600_000).proxy.readyGroups, 0)
})
test('9e. 截断：窗口未满（3/10）只能是 INCONCLUSIVE/window-incomplete，不发信号', () => {
  const group: SampleGroupKey = { ...GROUP, routeKey: 'trunc-incomplete-window' }
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 3; i += 1) detector.observe(usageSample(`cut-${String(i)}`, 200, { finishReason: 'max-tokens' }, group))
  const verdict = detector.evaluate(group, T0 + 3600_000)
  assert.equal(verdict.kind, 'none')
  const assessment = detector.assess(group, T0 + 3600_000).truncation
  assert.equal(assessment.class, 'INCONCLUSIVE')
  assert.equal(assessment.reason, 'window-incomplete')
  assert.equal(assessment.anomalousCount, 3)
  for (let i = 0; i < 7; i += 1) detector.observe(usageSample(`ok-${String(i)}`, 200, { finishReason: 'stop' }, group))
  const full = detector.evaluate(group, T0 + 3600_000)
  assert.equal(full.kind, 'MODEL_SIGNAL')
})

test('9f. 截断异常窗口的全部命中样本都取消晋升资格（不只前 5 个 hitIds）', () => {
  const group: SampleGroupKey = { ...GROUP, routeKey: 'trunc-freeze-all' }
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 10; i += 1) detector.observe(usageSample(`cut-${String(i)}`, 200, { finishReason: 'max-tokens' }, group))
  for (let i = 0; i < 5; i += 1) detector.observe(usageSample(`after-${String(i)}`, 200, { finishReason: 'stop' }, group))
  const assessment = detector.assess(group, T0 + 3600_000)
  const usage = assessment.reasoning.find((item) => item.source === 'usage')
  assert.ok(usage !== undefined)
  assert.equal(usage.baselineSamples, 0, '10 条异常命中都不得进入健康基线')
})
