/**
 * Spec §4 验收测试 · L0 模型信号（`src/modelsignal.ts`）。
 *
 * 全部纯内存、离线、不发请求。重点覆盖三件最容易做错的事：
 *   - 缺失 ≠ 0（窗口里 undefined 的样本跳过，不算低侧命中）；
 *   - 高低两组不凑数（各自与 minHits 比较）；
 *   - 基准不含当前评估窗口（先切掉最近 evaluationWindow 条）。
 *
 * 另外专门用一条测试证明：算法是**真实现**的（合成 reasoning 数据能触发
 * REASONING_LOW / REASONING_HIGH），同时本机没有 reasoning 字段时诚实返回
 * `no-reasoning-field` / `status().reasoningSignalAvailable === false`——
 * 而不是拿 outputTokens 冒充 reasoning 造信号。
 *
 * 运行：`node --test tests/modelsignal.test.ts`。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ModelSignalDetector,
  contextBucketOf,
  groupKeyOf,
  type ModelSignalVerdict,
  type ModelSignalSample,
  type SampleGroupKey,
} from '../src/modelsignal.ts'

/** 基准时刻（2026-03-10T08:00:00Z）。 */
const T0 = Date.parse('2026-03-10T08:00:00.000Z')
/** `evaluate()` 用的“当前时刻”。 */
const NOW = T0 + 60 * 60 * 1000

/** 全局单调计数器：保证 `at` 递增且 id 不撞。 */
let tick = 0

/** 造一个样本；`reasoningTokens` 省略即**字段缺失**（不是 0）。 */
function mkSample(
  id: string,
  group: SampleGroupKey,
  reasoningTokens?: number,
  extra: Partial<ModelSignalSample> = {},
): ModelSignalSample {
  tick += 1
  const sample: ModelSignalSample = { id, at: T0 + tick * 1000, group, ...extra }
  if (reasoningTokens !== undefined) sample.reasoningTokens = reasoningTokens
  return sample
}

/** 默认分组键。 */
const GROUP: SampleGroupKey = {
  routeKey: 'deepseek/deepseek-v4.1-flash',
  thinking: 'default',
  contextBucket: '8k-32k',
  phase: 'mid-turn',
}

/** 基于默认分组键造变体。 */
function groupWith(patch: Partial<SampleGroupKey> = {}): SampleGroupKey {
  return { ...GROUP, ...patch }
}

type ModelSignal = Extract<ModelSignalVerdict, { kind: 'MODEL_SIGNAL' }>
type ConfigDiagnosis = Extract<ModelSignalVerdict, { kind: 'CONFIG_DIAGNOSIS' }>
type NoSignal = Extract<ModelSignalVerdict, { kind: 'none' }>

/** 断言是 MODEL_SIGNAL 并收窄类型。 */
function asSignal(verdict: ModelSignalVerdict): ModelSignal {
  if (verdict.kind !== 'MODEL_SIGNAL') {
    assert.fail(`期望 MODEL_SIGNAL，实际：${JSON.stringify(verdict)}`)
  }
  return verdict
}

/** 断言是 CONFIG_DIAGNOSIS 并收窄类型。 */
function asConfigDiagnosis(verdict: ModelSignalVerdict): ConfigDiagnosis {
  if (verdict.kind !== 'CONFIG_DIAGNOSIS') {
    assert.fail(`期望 CONFIG_DIAGNOSIS，实际：${JSON.stringify(verdict)}`)
  }
  return verdict
}

/** 断言是无信号并收窄类型。 */
function asNone(verdict: ModelSignalVerdict): NoSignal {
  if (verdict.kind !== 'none') {
    assert.fail(`期望 none，实际：${JSON.stringify(verdict)}`)
  }
  return verdict
}

/** 喂 `count` 条 reasoning = `value` 的正常历史样本（finishReason='stop'）。 */
function seedBaseline(
  detector: ModelSignalDetector,
  group: SampleGroupKey,
  count = 20,
  value = 200,
  prefix = 'base',
): void {
  for (let i = 0; i < count; i += 1) {
    detector.observe(mkSample(`${prefix}-${i}`, group, value, { finishReason: 'stop' }))
  }
}

/** 喂评估窗口的样本；返回这些样本（便于去重/重放测试）。 */
function seedWindow(
  detector: ModelSignalDetector,
  group: SampleGroupKey,
  values: ReadonlyArray<number | undefined>,
  extra: Partial<ModelSignalSample> = {},
  prefix = 'win',
): ModelSignalSample[] {
  const samples: ModelSignalSample[] = []
  for (let i = 0; i < values.length; i += 1) {
    const sample = mkSample(`${prefix}-${i}`, group, values[i], { finishReason: 'stop', ...extra })
    detector.observe(sample)
    samples.push(sample)
  }
  return samples
}

/* --------------------------------- 1~3 -------------------------------- */

test('1. 基准不足 20 条 → insufficient-baseline', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 10)
  assert.deepEqual(detector.evaluate(GROUP, NOW), {
    kind: 'none',
    reason: 'insufficient-baseline',
  })
})

test('2. 基准 20 条但全无 reasoning 字段 → no-reasoning-field', () => {
  const detector = new ModelSignalDetector()
  // 25 条都没有 reasoningTokens：本机真实形状（只有 outputTokens）。
  for (let i = 0; i < 25; i += 1) {
    detector.observe(mkSample(`nr-${i}`, GROUP, undefined, { finishReason: 'stop', outputTokens: 120 }))
  }
  assert.deepEqual(detector.evaluate(GROUP, NOW), {
    kind: 'none',
    reason: 'no-reasoning-field',
  })
})

test('3. 基准 20 条 median=200 且窗口 5 条都是 200 → within-band', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 20, 200)
  seedWindow(detector, GROUP, [200, 200, 200, 200, 200])
  assert.deepEqual(detector.evaluate(GROUP, NOW), { kind: 'none', reason: 'within-band' })
})

/* --------------------------------- 4~8 -------------------------------- */

test('4. 窗口 5 条中 3 条为 0 → MODEL_SIGNAL / REASONING_LOW（明确的 0 算低）', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 20, 200)
  seedWindow(detector, GROUP, [0, 0, 0, 200, 200])
  const verdict = asSignal(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.trigger, 'REASONING_LOW')
  assert.equal(verdict.evidence.hits, 3)
  assert.equal(verdict.evidence.baselineSamples, 20)
  assert.equal(verdict.evidence.baselineMedian, 200)
  assert.equal(verdict.evidence.windowSize, 5)
  assert.deepEqual(verdict.evidence.hitIds, ['win-0', 'win-1', 'win-2'])
})

test('5. 窗口 5 条中 3 条为 50（< 60 = 30%）→ REASONING_LOW', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 20, 200)
  seedWindow(detector, GROUP, [50, 50, 50, 200, 200])
  const verdict = asSignal(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.trigger, 'REASONING_LOW')
  assert.equal(verdict.evidence.hits, 3)
  assert.equal(verdict.evidence.threshold?.low, 200 * 0.3)
})

test('6. 窗口 5 条中 3 条为 700（> 600 = 300%）→ REASONING_HIGH', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 20, 200)
  seedWindow(detector, GROUP, [700, 700, 700, 200, 200])
  const verdict = asSignal(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.trigger, 'REASONING_HIGH')
  assert.equal(verdict.evidence.hits, 3)
  assert.equal(verdict.evidence.threshold?.high, 600)
})

test('7. 窗口 2 低 + 2 高 → 无信号（高低两组不凑数）', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 20, 200)
  seedWindow(detector, GROUP, [0, 0, 700, 700, 200])
  const verdict = asNone(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.reason, 'within-band')
})

test('8. 窗口 3 条缺 reasoning（undefined）→ 无信号（缺失不算 0）', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 20, 200)
  seedWindow(detector, GROUP, [0, undefined, undefined, undefined, 200])
  // 有效样本只有 2 条 < evaluationWindow=5 → 不判定。
  // 若把 undefined 当 0，这里会得到 4 条低侧命中并误发 REASONING_LOW。
  const verdict = asNone(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.reason, 'within-band')
  assert.equal(detector.status().reasoningSignalAvailable, true)
})

/* -------------------------------- 9~13 -------------------------------- */

test('9. 基准 median=100（< 128）→ 比例规则不开启，窗口全 0 也无信号', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 20, 100)
  seedWindow(detector, GROUP, [0, 0, 0, 0, 0])
  const verdict = asNone(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.reason, 'insufficient-baseline')
})

test('10. 基准恰好 19 条 → insufficient-baseline', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 19, 200)
  seedWindow(detector, GROUP, [200, 200, 200, 200, 200])
  const verdict = asNone(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.reason, 'insufficient-baseline')
})

test('11. 基准恰好 20 条 → 可判定（能发出信号）', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 20, 200)
  seedWindow(detector, GROUP, [0, 0, 0, 200, 200])
  const verdict = asSignal(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.evidence.baselineSamples, 20)
})

test('12. 排除样本不进窗口：5 条低 reasoning 但都 cancelled → 无信号', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 25, 200)
  seedWindow(detector, GROUP, [0, 0, 0, 0, 0], { excludeReason: 'cancelled' })
  assert.deepEqual(detector.evaluate(GROUP, NOW), { kind: 'none', reason: 'within-band' })
  assert.equal(detector.status().excluded['cancelled'], 5)
  assert.equal(detector.status().samples, 25)
})

test('13. 短答排除：short-answer 既不计入基准也不计入窗口', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 25, 200)
  seedWindow(detector, GROUP, [0, 0, 0, 0, 0], { excludeReason: 'short-answer' })
  assert.deepEqual(detector.evaluate(GROUP, NOW), { kind: 'none', reason: 'within-band' })
  assert.equal(detector.status().excluded['short-answer'], 5)
  assert.equal(detector.status().samples, 25)
})

/* ------------------------------- 14~18 -------------------------------- */

test('14. 最近 10 条中 3 条 max-tokens 且无 explicitMaxTokens → MODEL_SIGNAL / TRUNCATION', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 7; i += 1) {
    detector.observe(mkSample(`ok-${i}`, GROUP, 200, { finishReason: 'stop' }))
  }
  for (let i = 0; i < 3; i += 1) {
    detector.observe(mkSample(`cut-${i}`, GROUP, 200, { finishReason: 'max-tokens' }))
  }
  const verdict = asSignal(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.trigger, 'TRUNCATION')
  assert.equal(verdict.evidence.truncationCount, 3)
  assert.equal(verdict.evidence.explicitCapCount, 0)
  assert.equal(verdict.evidence.hits, 3)
  assert.equal(verdict.evidence.windowSize, 10)
})

test('15. 3 条截断都顶到显式输出上限（output ≥ maxTokens）→ CONFIG_DIAGNOSIS（V0.3 三分类）', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 7; i += 1) {
    detector.observe(mkSample(`ok-${i}`, GROUP, 200, { finishReason: 'stop' }))
  }
  for (let i = 0; i < 3; i += 1) {
    // V0.3：**只有 maxTokens 本身不足以证明配置是原因**；必须输出真的顶到了上限。
    detector.observe(
      mkSample(`cut-${i}`, GROUP, 200, {
        finishReason: 'max-tokens',
        explicitMaxTokens: 512,
        outputTokens: 512,
      }),
    )
  }
  const verdict = asConfigDiagnosis(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.trigger, 'TRUNCATION_WITH_EXPLICIT_CAP')
  assert.equal(verdict.evidence.truncationCount, 3)
  assert.equal(verdict.evidence.explicitCapCount, 3)
  assert.equal(verdict.evidence.configCausedCount, 3)
})

test('16. 混合（2 条配置导致 + 1 条异常）→ 异常命中 1 < 3，不发信号（V0.3 三分类）', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 23; i += 1) {
    detector.observe(mkSample(`ok-${i}`, GROUP, 200, { finishReason: 'stop' }))
  }
  detector.observe(
    mkSample('cut-0', GROUP, 200, { finishReason: 'max-tokens', explicitMaxTokens: 256, outputTokens: 256 }),
  )
  detector.observe(
    mkSample('cut-1', GROUP, 200, { finishReason: 'max-tokens', explicitMaxTokens: 256, outputTokens: 256 }),
  )
  detector.observe(mkSample('cut-2', GROUP, 200, { finishReason: 'max-tokens' }))
  assert.deepEqual(detector.evaluate(GROUP, NOW), { kind: 'none', reason: 'within-band' })
  const assessment = detector.assess(GROUP, NOW).truncation
  assert.equal(assessment.class, 'INCONCLUSIVE')
  assert.equal(assessment.configCausedCount, 2)
  assert.equal(assessment.anomalousCount, 1)
  assert.equal(assessment.attribution, 'mixed')
})

test('17. 只有 2 条截断 → within-band（截断规则不触发）', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 23; i += 1) {
    detector.observe(mkSample(`ok-${i}`, GROUP, 200, { finishReason: 'stop' }))
  }
  for (let i = 0; i < 2; i += 1) {
    detector.observe(mkSample(`cut-${i}`, GROUP, 200, { finishReason: 'max-tokens' }))
  }
  const verdict = asNone(detector.evaluate(GROUP, NOW))
  assert.equal(verdict.reason, 'within-band')
})

test('18. 截断优先于 reasoning：两组规则同时满足 → 返回 TRUNCATION', () => {
  // 同一批数据，只把 3 条低 reasoning 的 finishReason 从 stop 换成 max-tokens。
  const build = (finishReason: string): ModelSignalDetector => {
    const detector = new ModelSignalDetector()
    seedBaseline(detector, GROUP, 20, 200)
    for (let i = 0; i < 3; i += 1) {
      detector.observe(mkSample(`w-${i}`, GROUP, 0, { finishReason }))
    }
    detector.observe(mkSample('w-3', GROUP, 200, { finishReason: 'stop' }))
    detector.observe(mkSample('w-4', GROUP, 200, { finishReason: 'stop' }))
    return detector
  }

  // 对照：不给截断证据时，reasoning 规则本身确实会触发。
  assert.equal(asSignal(build('stop').evaluate(GROUP, NOW)).trigger, 'REASONING_LOW')
  // 主断言：两条规则同时满足时，截断优先。
  const verdict = asSignal(build('max-tokens').evaluate(GROUP, NOW))
  assert.equal(verdict.trigger, 'TRUNCATION')
})

/* ------------------------------- 19~21 -------------------------------- */

test('19. 去重：同一窗口状态再次 observe 不重复发信号', () => {
  const detector = new ModelSignalDetector()
  const all: ModelSignalSample[] = []
  for (let i = 0; i < 20; i += 1) all.push(mkSample(`d-base-${i}`, GROUP, 200, { finishReason: 'stop' }))
  const window = [0, 0, 0, 200, 200]
  for (let i = 0; i < window.length; i += 1) {
    all.push(mkSample(`d-win-${i}`, GROUP, window[i], { finishReason: 'stop' }))
  }

  let last: ModelSignalVerdict = { kind: 'none', reason: 'no-anomaly' }
  for (const sample of all) last = detector.observe(sample)
  assert.equal(asSignal(last).trigger, 'REASONING_LOW')

  // 重放第 25 条（同一 id、同一窗口状态）→ 被指纹抑制。
  const replay = asNone(detector.observe(all[all.length - 1]!))
  assert.equal(replay.reason, 'no-anomaly')
  // 重放不入组：样本数仍是 25。
  assert.equal(detector.status().samples, 25)
})

test('20. 去重失效：窗口变化（新的第 5 条）后仍命中可再次发信号', () => {
  const detector = new ModelSignalDetector()
  const all: ModelSignalSample[] = []
  for (let i = 0; i < 20; i += 1) all.push(mkSample(`e-base-${i}`, GROUP, 200, { finishReason: 'stop' }))
  for (const [i, value] of [0, 0, 0, 200, 200].entries()) {
    all.push(mkSample(`e-win-${i}`, GROUP, value, { finishReason: 'stop' }))
  }
  let last: ModelSignalVerdict = { kind: 'none', reason: 'no-anomaly' }
  for (const sample of all) last = detector.observe(sample)
  assert.equal(asSignal(last).trigger, 'REASONING_LOW')

  // 新的第 26 条（窗口变成 0,0,200,200,0）→ 指纹里的“窗口最后一个样本 id”变了。
  const next = mkSample('e-win-5', GROUP, 0, { finishReason: 'stop' })
  assert.equal(asSignal(detector.observe(next)).trigger, 'REASONING_LOW')
})

test('21. 分组隔离：group A 触发不影响 group B 的判定', () => {
  const detector = new ModelSignalDetector()
  const groupA = groupWith({ routeKey: 'provider/model-a' })
  const groupB = groupWith({ routeKey: 'provider/model-b' })

  // 交错喂入，证明互不串味。
  for (let i = 0; i < 20; i += 1) {
    detector.observe(mkSample(`a-base-${i}`, groupA, 200, { finishReason: 'stop' }))
    detector.observe(mkSample(`b-base-${i}`, groupB, 200, { finishReason: 'stop' }))
  }
  const windowA = [0, 0, 0, 200, 200]
  const windowB = [200, 200, 200, 200, 200]
  for (let i = 0; i < 5; i += 1) {
    detector.observe(mkSample(`a-win-${i}`, groupA, windowA[i], { finishReason: 'stop' }))
    detector.observe(mkSample(`b-win-${i}`, groupB, windowB[i], { finishReason: 'stop' }))
  }

  assert.equal(asSignal(detector.evaluate(groupA, NOW)).trigger, 'REASONING_LOW')
  assert.deepEqual(detector.evaluate(groupB, NOW), { kind: 'none', reason: 'within-band' })
  assert.equal(detector.status().groups, 2)
})

/* ------------------------------- 22~26 -------------------------------- */

test('22. 有界：同组喂 500 个样本 → samples ≤ 64', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 500; i += 1) {
    detector.observe(mkSample(`bounded-${i}`, GROUP, 200, { finishReason: 'stop' }))
  }
  const status = detector.status()
  assert.ok(status.samples <= 64, `samples=${status.samples}`)
  assert.equal(status.samples, 64)
})

test('23. 有界：喂 500 个不同 group → groups ≤ 128', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 500; i += 1) {
    const group = groupWith({ routeKey: `provider/model-${i}` })
    detector.observe(mkSample(`g-${i}`, group, 200, { finishReason: 'stop' }))
  }
  const status = detector.status()
  assert.ok(status.groups <= 128, `groups=${status.groups}`)
  assert.equal(status.groups, 128)
})

test('24. status() 在无 reasoning 数据时 → reasoningSignalAvailable:false + NO_REASONING_FIELD', () => {
  const detector = new ModelSignalDetector()
  for (let i = 0; i < 10; i += 1) {
    detector.observe(mkSample(`plain-${i}`, GROUP, undefined, { finishReason: 'stop', outputTokens: 300 }))
  }
  const status = detector.status()
  assert.equal(status.reasoningSignalAvailable, false)
  assert.equal(status.reasoningSignalReason, 'NO_REASONING_FIELD')
  assert.equal(status.truncationSignalAvailable, true)
  assert.equal(status.groups, 1)
})

test('25. status() 在有 reasoning 数据时 → reasoningSignalAvailable:true', () => {
  const detector = new ModelSignalDetector()
  detector.observe(mkSample('with-reasoning', GROUP, 200, { finishReason: 'stop' }))
  const status = detector.status()
  assert.equal(status.reasoningSignalAvailable, true)
  assert.equal(status.reasoningSignalReason, undefined)
})

test('26. evaluate() 幂等：连续 3 次同判定且不改变 status().samples', () => {
  const detector = new ModelSignalDetector()
  seedBaseline(detector, GROUP, 20, 200)
  seedWindow(detector, GROUP, [0, 0, 0, 200, 200])
  const before = detector.status()

  const first = detector.evaluate(GROUP, NOW)
  const second = detector.evaluate(GROUP, NOW)
  const third = detector.evaluate(GROUP, NOW)
  assert.deepEqual(second, first)
  assert.deepEqual(third, first)
  assert.equal(asSignal(first).trigger, 'REASONING_LOW')

  const after = detector.status()
  assert.equal(after.samples, before.samples)
  assert.equal(after.groups, before.groups)
})

/* ------------------------------- 27~28 -------------------------------- */

test('27. contextBucketOf：分桶边界与缺失值', () => {
  assert.equal(contextBucketOf(0), '0-8k')
  assert.equal(contextBucketOf(1000), '0-8k')
  assert.equal(contextBucketOf(8192), '8k-32k')
  assert.equal(contextBucketOf(9000), '8k-32k')
  assert.equal(contextBucketOf(32768), '32k-128k')
  assert.equal(contextBucketOf(40000), '32k-128k')
  assert.equal(contextBucketOf(131072), '128k+')
  assert.equal(contextBucketOf(200000), '128k+')
  // 缺失不归入任何已知桶，也绝不当 0 落进 '0-8k'。
  assert.equal(contextBucketOf(undefined), 'unknown')
})

test('28. groupKeyOf：稳定 join，thinking 不同则不同', () => {
  const key = groupKeyOf(GROUP)
  assert.equal(groupKeyOf({ ...GROUP }), key)
  assert.notEqual(groupKeyOf(groupWith({ thinking: 'high' })), key)
  assert.notEqual(groupKeyOf(groupWith({ routeKey: 'other/model-b' })), key)
  assert.notEqual(groupKeyOf(groupWith({ contextBucket: '128k+' })), key)
  assert.notEqual(groupKeyOf(groupWith({ phase: 'first-step' })), key)
  // NUL 分隔：段内容里出现分隔符也不会串键。
  assert.ok(key.includes('\0'), key)
  assert.notEqual(
    groupKeyOf({ routeKey: 'a', thinking: 'b', contextBucket: 'c', phase: 'd' }),
    groupKeyOf({ routeKey: 'ab', thinking: 'c', contextBucket: 'd', phase: '' }),
  )
})
