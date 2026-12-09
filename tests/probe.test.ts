/**
 * Step 5 验收测试（node:test + node:assert/strict）。
 *
 * 原则：
 * - 全部离线：只用假 `ProbeTransport`，不发任何真实请求、不读网络；
 * - 题库内容全部为合成内容，测试里也不出现真实库名/API；
 * - 评分器与统计函数都是纯函数，测试可重复。
 *
 * 运行：`node --test tests/probe.test.ts`（Node 24 原生类型剥离直接跑 `.ts`）。
 *
 * 说明：SPEC §3.3 的 p 值表曾把 `5:0` 误算为 0.1875（实际是 P(X≥4)）、把 `4:0` 误算为
 * 0.3125（实际是 P(X≥3)）。本测试按 `p = Σ_{k=b}^{m} C(m,k)·0.5^m` 的正确值断言，
 * 因此 `5:0` 在默认 `maxP=0.05` 下 **CONFIRMED**、`4:0` 才是 NOT_CONFIRMED。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BANK_VERSION,
  DEFAULT_POLICY,
  MAX_SEED,
  PROBE_SYSTEM_PROMPT,
  QUESTION_TYPES,
  RECOVERY_POLICY,
  binomialUpperTail,
  buildRound,
  computePairStats,
  confirmDegraded,
  confirmRecovery,
  runRound,
  scoreAnswer,
} from '../src/probe.ts'
import type { PairOutcome, ProbeQuestion, ProbeRound, ProbeTransport } from '../src/probe.ts'

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

const snapshot = (value: unknown): string => JSON.stringify(value)
const LIMITS = { maxInputTokens: 2048, maxOutputTokens: 128 }

function buildLevels(seed: number): Record<1 | 2 | 3, ProbeRound> {
  return {
    1: buildRound({ level: 1, seed }),
    2: buildRound({ level: 2, seed }),
    3: buildRound({ level: 3, seed }),
  }
}

function allQuestions(rounds: readonly ProbeRound[]): ProbeQuestion[] {
  const out: ProbeQuestion[] = []
  for (const round of rounds) {
    out.push(...round.goQuestions)
    out.push(...round.officialQuestions)
    for (const pair of round.pairs) out.push(pair.question)
  }
  return out
}

// ---------------------------------------------------------------------------
// 题库（1–7）
// ---------------------------------------------------------------------------

test('1. 同 (level, seed) 两次 buildRound 深相等（可复现）', () => {
  for (const level of [1, 2, 3] as const) {
    const first = buildRound({ level, seed: 20250 })
    const second = buildRound({ level, seed: 20250 })
    assert.notStrictEqual(first, second, '每次调用都应返回新对象')
    assert.equal(snapshot(first), snapshot(second))
  }
})

test('2. 不同 seed 结果不同', () => {
  for (const level of [1, 2, 3] as const) {
    const low = buildRound({ level, seed: 111 })
    const high = buildRound({ level, seed: 112 })
    assert.notEqual(snapshot(low), snapshot(high), `level=${level} 的题目实例应随 seed 变化`)
  }
})

test('3. L1：2 道题、类型不同、官方侧为空', () => {
  const round = buildRound({ level: 1, seed: 7 })
  assert.equal(round.goQuestions.length, 2)
  assert.equal(new Set(round.goQuestions.map((question) => question.type)).size, 2)
  assert.equal(round.officialQuestions.length, 0)
  assert.equal(round.pairs.length, 2)
  assert.equal(round.level, 1)
})

test('4. L2：6 个 pair、六类各 1、同对同题、同轮 id 不重复', () => {
  const round = buildRound({ level: 2, seed: 42 })
  assert.equal(round.pairs.length, 6)
  assert.equal(round.goQuestions.length, 6)
  assert.equal(round.officialQuestions.length, 6)
  const counts = new Map<string, number>()
  for (const question of round.goQuestions) {
    counts.set(question.type, (counts.get(question.type) ?? 0) + 1)
  }
  assert.equal(counts.size, 6)
  for (const type of QUESTION_TYPES) assert.equal(counts.get(type), 1)
  for (let i = 0; i < 6; i += 1) {
    assert.equal(round.goQuestions[i]!.id, round.officialQuestions[i]!.id)
    assert.equal(round.pairs[i]!.question.id, round.goQuestions[i]!.id)
  }
  const ids = round.goQuestions.map((question) => question.id)
  assert.equal(new Set(ids).size, ids.length)
})

test('5. L3：12 个 pair、六类各 2、无重复', () => {
  const round = buildRound({ level: 3, seed: 43 })
  assert.equal(round.pairs.length, 12)
  assert.equal(round.goQuestions.length, 12)
  assert.equal(round.officialQuestions.length, 12)
  const counts = new Map<string, number>()
  for (const question of round.goQuestions) {
    counts.set(question.type, (counts.get(question.type) ?? 0) + 1)
  }
  assert.equal(counts.size, 6)
  for (const type of QUESTION_TYPES) assert.equal(counts.get(type), 2)
  for (let i = 0; i < 12; i += 1) {
    assert.equal(round.goQuestions[i]!.id, round.officialQuestions[i]!.id)
  }
  const ids = round.goQuestions.map((question) => question.id)
  assert.equal(new Set(ids).size, ids.length)
  // 同一 (type, prompt) 组合在本轮内不得重复。
  const keys = round.goQuestions.map((question) => `${question.type}\u0000${question.prompt}`)
  assert.equal(new Set(keys).size, keys.length)
})

test('6. 题库内容不含真实库名/包名', () => {
  const banned = [
    'react', 'lodash', 'numpy', 'django', 'tensorflow', 'pytorch', 'pandas',
    'vue', 'angular', 'jquery', 'axios', 'redux', 'express', 'flask', 'spring',
    'rails', 'next.js', 'webpack', 'vite', 'babel', 'jest', 'mocha', 'axios',
  ]
  const rounds = [0, 1, 4242, MAX_SEED].flatMap((seed) => Object.values(buildLevels(seed)))
  const haystacks = [PROBE_SYSTEM_PROMPT, ...allQuestions(rounds).flatMap((question) => [question.prompt, question.scoringRule])]
  for (const text of haystacks) {
    const lower = text.toLowerCase()
    for (const word of banned) {
      assert.equal(lower.includes(word), false, `题面/规则里出现了真实包名 "${word}"`)
    }
  }
})

test('7. 每题 scoringRule 非空、expected 类型与 answerKind 匹配', () => {
  const rounds = [0, 5, 9001].flatMap((seed) => Object.values(buildLevels(seed)))
  for (const question of allQuestions(rounds)) {
    assert.ok(question.scoringRule.trim().length > 0, `${question.id} 缺少 scoringRule`)
    assert.ok(question.prompt.length > 0)
    assert.match(question.id, new RegExp(`^${BANK_VERSION}:${question.type}:\\d+$`))
    if (question.answerKind === 'choice') {
      assert.equal(typeof question.expected, 'string')
      assert.match(question.expected as string, /^[A-F]$/)
    } else if (question.answerKind === 'integer') {
      assert.equal(typeof question.expected, 'number')
      assert.ok(Number.isInteger(question.expected))
    } else {
      assert.equal(typeof question.expected, 'object')
      const expected = question.expected as Record<string, unknown>
      const required = question.constraints?.requiredKeys ?? []
      assert.ok(required.length > 0, `${question.id} 的 toolcall 题缺少 requiredKeys`)
      for (const key of required) assert.ok(Object.prototype.hasOwnProperty.call(expected, key))
      for (const [key, allowed] of Object.entries(question.constraints?.allowedValues ?? {})) {
        assert.ok(Array.isArray(allowed) && allowed.length > 0, `${question.id}.${key} 的枚举为空`)
        for (const value of allowed) assert.equal(typeof value, 'string')
      }
    }
  }
})

// ---------------------------------------------------------------------------
// 评分（8–21）
// ---------------------------------------------------------------------------

function choiceQuestion(expected: string): ProbeQuestion {
  return {
    id: 'test:bug-localize:0',
    type: 'bug-localize',
    prompt: '合成测试题',
    answerKind: 'choice',
    expected,
    scoringRule: '选择规则',
  }
}

function integerQuestion(expected: number): ProbeQuestion {
  return {
    id: 'test:code-output:0',
    type: 'code-output',
    prompt: '合成测试题',
    answerKind: 'integer',
    expected,
    scoringRule: '整数规则',
  }
}

function toolQuestion(
  expected: Record<string, unknown>,
  requiredKeys: string[],
  allowedValues?: Record<string, string[]>,
): ProbeQuestion {
  return {
    id: 'test:tool-call:0',
    type: 'tool-call',
    prompt: '合成测试题',
    answerKind: 'toolcall',
    expected,
    constraints: allowedValues === undefined
      ? { requiredKeys }
      : { requiredKeys, allowedValues },
    scoringRule: '工具规则',
  }
}

const TOOL_EXPECTED: Record<string, unknown> = { slot: 'north', box: 'crate-3', units: 7 }
const TOOL_REQUIRED = ['slot', 'box', 'units']
const TOOL_ENUM = { slot: ['north', 'south', 'east'] }

test('8. choice 命中期望字母 B', () => {
  const result = scoreAnswer({ question: choiceQuestion('B'), rawOutput: 'B' })
  assert.equal(result.correct, true)
  assert.equal(result.evidence.reason, 'match')
  assert.equal(result.evidence.extracted, 'B')
  assert.equal(result.evidence.expectedLabel, 'B')
})

test('9. choice 大小写与多余说明文字仍能提取唯一字母', () => {
  const result = scoreAnswer({ question: choiceQuestion('B'), rawOutput: '我认为答案是 b，因为该行与目标不符。' })
  assert.equal(result.correct, true)
  assert.equal(result.evidence.reason, 'match')
  assert.equal(result.evidence.extracted, 'B')
})

test('10. choice 出现两个不同字母 → ambiguous-multiple-answers 且判错', () => {
  const result = scoreAnswer({ question: choiceQuestion('B'), rawOutput: 'B 或 D 都可能' })
  assert.equal(result.correct, false)
  assert.equal(result.evidence.reason, 'ambiguous-multiple-answers')
  assert.equal(result.evidence.extracted, null)
})

test('11. integer 命中期望整数', () => {
  const result = scoreAnswer({ question: integerQuestion(42), rawOutput: '答案是 42。' })
  assert.equal(result.correct, true)
  assert.equal(result.evidence.reason, 'match')
  assert.equal(result.evidence.extracted, '42')
})

test('12. integer 出现多个不同整数 → ambiguous-multiple-answers', () => {
  const result = scoreAnswer({ question: integerQuestion(42), rawOutput: '先算 41，最后得 42' })
  assert.equal(result.correct, false)
  assert.equal(result.evidence.reason, 'ambiguous-multiple-answers')
})

test('13. integer 支持负整数', () => {
  const result = scoreAnswer({ question: integerQuestion(-7), rawOutput: '结果为 -7' })
  assert.equal(result.correct, true)
  assert.equal(result.evidence.extracted, '-7')
  const wrong = scoreAnswer({ question: integerQuestion(-7), rawOutput: '结果为 7' })
  assert.equal(wrong.correct, false)
  assert.equal(wrong.evidence.reason, 'mismatch')
})

test('14. toolcall 纯 JSON 且完全匹配 → match', () => {
  const result = scoreAnswer({
    question: toolQuestion(TOOL_EXPECTED, TOOL_REQUIRED, TOOL_ENUM),
    rawOutput: '{"slot":"north","box":"crate-3","units":7}',
  })
  assert.equal(result.correct, true)
  assert.equal(result.evidence.reason, 'match')
  assert.equal(result.evidence.extracted, null)
  assert.equal(result.evidence.expectedLabel, 'slot,box,units')
})

test('15. toolcall 带 ```json 围栏仍能解析', () => {
  const result = scoreAnswer({
    question: toolQuestion(TOOL_EXPECTED, TOOL_REQUIRED, TOOL_ENUM),
    rawOutput: '```json\n{"slot":"north","box":"crate-3","units":7}\n```',
  })
  assert.equal(result.correct, true)
  assert.equal(result.evidence.reason, 'match')
})

test('16. toolcall 缺必填键 → missing-required-key', () => {
  const result = scoreAnswer({
    question: toolQuestion(TOOL_EXPECTED, TOOL_REQUIRED, TOOL_ENUM),
    rawOutput: '{"slot":"north","box":"crate-3"}',
  })
  assert.equal(result.correct, false)
  assert.equal(result.evidence.reason, 'missing-required-key')
})

test('17. toolcall 枚举值不符 → invalid-enum-value', () => {
  const result = scoreAnswer({
    question: toolQuestion(TOOL_EXPECTED, TOOL_REQUIRED, TOOL_ENUM),
    rawOutput: '{"slot":"west","box":"crate-3","units":7}',
  })
  assert.equal(result.correct, false)
  assert.equal(result.evidence.reason, 'invalid-enum-value')
})

test('18. toolcall 值类型不符 → wrong-type', () => {
  const result = scoreAnswer({
    question: toolQuestion(TOOL_EXPECTED, TOOL_REQUIRED, TOOL_ENUM),
    rawOutput: '{"slot":"north","box":"crate-3","units":"7"}',
  })
  assert.equal(result.correct, false)
  assert.equal(result.evidence.reason, 'wrong-type')
})

test('19. toolcall 括号配对成功但 JSON 非法 → invalid-json', () => {
  const result = scoreAnswer({
    question: toolQuestion(TOOL_EXPECTED, TOOL_REQUIRED, TOOL_ENUM),
    rawOutput: '{"slot":"north","box":"crate-3","units":7,}',
  })
  assert.equal(result.correct, false)
  assert.equal(result.evidence.reason, 'invalid-json')
})

test('20. 空输出 → no-answer-found（三种题型一致）', () => {
  const choice = scoreAnswer({ question: choiceQuestion('B'), rawOutput: '' })
  assert.equal(choice.evidence.reason, 'no-answer-found')
  assert.equal(choice.correct, false)
  const integer = scoreAnswer({ question: integerQuestion(42), rawOutput: '   ' })
  assert.equal(integer.evidence.reason, 'no-answer-found')
  const tool = scoreAnswer({ question: toolQuestion(TOOL_EXPECTED, TOOL_REQUIRED, TOOL_ENUM), rawOutput: '没有调用' })
  assert.equal(tool.evidence.reason, 'no-answer-found')
})

test('21. 评分器是纯函数：同一输入调用三次结果相同且不改输入', () => {
  const question = toolQuestion(TOOL_EXPECTED, TOOL_REQUIRED, TOOL_ENUM)
  const rawOutput = '```json\n{"slot":"north","box":"crate-3","units":7,"note":"extra"}\n```'
  const before = snapshot({ question, rawOutput })
  const results = [0, 1, 2].map(() => scoreAnswer({ question, rawOutput }))
  assert.equal(snapshot(results[0]), snapshot(results[1]))
  assert.equal(snapshot(results[1]), snapshot(results[2]))
  assert.equal(snapshot({ question, rawOutput }), before, '评分器不得修改入参')
  // 多余键被忽略，但仍被记录成标签级证据。
  assert.equal(results[0]!.correct, true)
  assert.deepEqual(results[0]!.evidence.extraKeys, ['note'])
})

// ---------------------------------------------------------------------------
// 配对统计（22–37）
// ---------------------------------------------------------------------------

function outcome(pairIndex: number, goCorrect: boolean | null, officialCorrect: boolean | null): PairOutcome {
  return { pairIndex, questionId: `q-${pairIndex}`, goCorrect, officialCorrect }
}

/** L2 场景：b/c/bothCorrect/bothWrong 拼出恰好 6 个有效配对。 */
function l2Scenario(b: number, c: number, bothCorrect: number, bothWrong: number): PairOutcome[] {
  const spec: [boolean, boolean][] = []
  for (let i = 0; i < b; i += 1) spec.push([false, true])
  for (let i = 0; i < c; i += 1) spec.push([true, false])
  for (let i = 0; i < bothCorrect; i += 1) spec.push([true, true])
  for (let i = 0; i < bothWrong; i += 1) spec.push([false, false])
  assert.equal(spec.length, 6, 'L2 场景必须恰好 6 个配对')
  return spec.map(([go, official], index) => outcome(index, go, official))
}

/** L3 场景：恰好 12 个有效配对。 */
function l3Scenario(b: number, c: number, bothCorrect: number, bothWrong: number): PairOutcome[] {
  const spec: [boolean, boolean][] = []
  for (let i = 0; i < b; i += 1) spec.push([false, true])
  for (let i = 0; i < c; i += 1) spec.push([true, false])
  for (let i = 0; i < bothCorrect; i += 1) spec.push([true, true])
  for (let i = 0; i < bothWrong; i += 1) spec.push([false, false])
  assert.equal(spec.length, 12, 'L3 场景必须恰好 12 个配对')
  return spec.map(([go, official], index) => outcome(index, go, official))
}

test('22. 两侧全对 → b=c=0、p=1、delta=0', () => {
  const stats = computePairStats(l2Scenario(0, 0, 6, 0), 6)
  assert.equal(stats.b, 0)
  assert.equal(stats.c, 0)
  assert.equal(stats.p, 1)
  assert.equal(stats.delta, 0)
  assert.equal(stats.validPairs, 6)
  assert.equal(stats.officialCorrectCount, 6)
  assert.equal(stats.goCorrectCount, 6)
  assert.equal(binomialUpperTail(0, 0), 1)
})

test('23. 6:0 → p = 1/64 = 0.015625', () => {
  const stats = computePairStats(l2Scenario(6, 0, 0, 0), 6)
  assert.equal(stats.b, 6)
  assert.equal(stats.c, 0)
  assert.ok(Math.abs(stats.p - 1 / 64) < 1e-12, `p=${stats.p}`)
  assert.ok(Math.abs(stats.p - 0.015625) < 1e-12)
  assert.ok(Math.abs(stats.delta - 1) < 1e-12)
})

test('24. 5:0 → p = P(X≥5) = 1/32 = 0.03125（SPEC 草稿的 0.1875 是 P(X≥4)，错误）', () => {
  const stats = computePairStats(l2Scenario(5, 0, 1, 0), 6)
  assert.equal(stats.b, 5)
  assert.equal(stats.c, 0)
  // m = b + c = 5，P(Bin(5,.5) ≥ 5) = C(5,5)/2^5 = 1/32。
  assert.ok(Math.abs(stats.p - 1 / 32) < 1e-12, `p=${stats.p}`)
  assert.ok(Math.abs(stats.p - 0.03125) < 1e-12)
  assert.ok(Math.abs(stats.delta - 5 / 6) < 1e-12)
})

test('25. 5:1 → m=6，p = P(X≥5) = 7/64 = 0.109375', () => {
  const stats = computePairStats(l2Scenario(5, 1, 0, 0), 6)
  assert.equal(stats.b, 5)
  assert.equal(stats.c, 1)
  assert.ok(Math.abs(stats.p - 7 / 64) < 1e-12, `p=${stats.p}`)
  assert.ok(Math.abs(stats.p - 0.109375) < 1e-12)
})

test('26. L3 8:1 → m=9，p = (C(9,8)+C(9,9))/512 = 0.01953125', () => {
  const stats = computePairStats(l3Scenario(8, 1, 3, 0), 12)
  assert.equal(stats.b, 8)
  assert.equal(stats.c, 1)
  assert.ok(Math.abs(stats.p - 10 / 512) < 1e-12, `p=${stats.p}`)
  assert.ok(Math.abs(stats.p - 0.01953125) < 1e-12)
  assert.equal(stats.officialCorrectCount, 11)
  assert.ok(Math.abs(stats.delta - 7 / 12) < 1e-12)
})

test('27. 无效配对：validPairs<n → INCONCLUSIVE + INVALID_PAIRS，且 Δ 分母仍是 n', () => {
  const outcomes = [
    outcome(0, null, null),
    outcome(1, false, true),
    outcome(2, false, true),
    outcome(3, false, true),
    outcome(4, false, true),
    outcome(5, true, true),
  ]
  const stats = computePairStats(outcomes, 6)
  assert.equal(stats.n, 6)
  assert.equal(stats.validPairs, 5)
  assert.equal(stats.b, 4)
  // Δ 的分母是 n=6（不是 validPairs=5），即 4/6 而不是 4/5。
  assert.ok(Math.abs(stats.delta - 4 / 6) < 1e-12, `delta=${stats.delta}`)
  const result = confirmDegraded({ stats, level: 2 })
  assert.equal(result.verdict, 'INCONCLUSIVE')
  assert.deepEqual(result.reasons, ['INVALID_PAIRS'])
})

test('28. 6:0 → CONFIRMED', () => {
  const stats = computePairStats(l2Scenario(6, 0, 0, 0), 6)
  const result = confirmDegraded({ stats, level: 2 })
  assert.ok(Math.abs(stats.p - 1 / 64) < 1e-12)
  assert.equal(result.verdict, 'CONFIRMED')
  assert.deepEqual(result.reasons, ['ALL_PAIRS_VALID', 'ALL_THRESHOLDS_MET'])
  assert.equal(result.policy.maxP, 0.05)
})

test('29. 5:0 → CONFIRMED（规格阈值自洽；p=1/32≤0.05，Δ=5/6）', () => {
  // 推导：m = b + c = 5，精确单侧 McNemar
  //   p = P(Bin(5, 0.5) ≥ 5) = C(5,5)·0.5^5 = 1/32 = 0.03125 ≤ 0.05 ✓
  //   Δ = (b - c)/n = 5/6 ≈ 0.833 ≥ 0.50 ✓，官方正确 6/6 ≥ 5 ✓ → CONFIRMED
  // （SPEC 早期草稿把此项误算为 P(X≥4)=0.1875，据此误判"与 p≤0.05 不相容"，已撤销。）
  const stats = computePairStats(l2Scenario(5, 0, 1, 0), 6)
  assert.ok(Math.abs(stats.p - 1 / 32) < 1e-12)
  assert.equal(stats.officialCorrectCount, 6)
  assert.ok(Math.abs(stats.delta - 5 / 6) < 1e-12)
  const result = confirmDegraded({ stats, level: 2 })
  assert.equal(result.verdict, 'CONFIRMED')
  assert.deepEqual(result.reasons, ['ALL_PAIRS_VALID', 'ALL_THRESHOLDS_MET'])
})

test('30. 4:0 → NOT_CONFIRMED（P_TOO_LARGE：p=1/16=0.0625>0.05）', () => {
  const stats = computePairStats(l2Scenario(4, 0, 1, 1), 6)
  assert.ok(Math.abs(stats.p - 1 / 16) < 1e-12)
  assert.equal(stats.officialCorrectCount, 5)
  assert.ok(Math.abs(stats.delta - 4 / 6) < 1e-12)
  const result = confirmDegraded({ stats, level: 2 })
  assert.equal(result.verdict, 'NOT_CONFIRMED')
  assert.deepEqual(result.reasons, ['ALL_PAIRS_VALID', 'P_TOO_LARGE'])
})

test('31. 5:1 → NOT_CONFIRMED（P_TOO_LARGE：p=7/64≈0.109）', () => {
  const stats = computePairStats(l2Scenario(5, 1, 0, 0), 6)
  assert.ok(Math.abs(stats.p - 7 / 64) < 1e-12)
  assert.equal(stats.officialCorrectCount, 5)
  const result = confirmDegraded({ stats, level: 2 })
  assert.equal(result.verdict, 'NOT_CONFIRMED')
  assert.deepEqual(result.reasons, ['ALL_PAIRS_VALID', 'P_TOO_LARGE'])
})

test('32. L3 8:1 → CONFIRMED（p=10/512≤0.05，Δ=7/12≥0.5，官方 11/12≥8）', () => {
  const stats = computePairStats(l3Scenario(8, 1, 3, 0), 12)
  assert.ok(Math.abs(stats.p - 10 / 512) < 1e-12)
  assert.equal(stats.officialCorrectCount, 11)
  const result = confirmDegraded({ stats, level: 3 })
  assert.equal(result.verdict, 'CONFIRMED')
  assert.equal(result.policy.minOfficialPass, 8)
})

test('33. L3 官方低于最低合格线 → NOT_CONFIRMED（OFFICIAL_BELOW_FLOOR，先于统计阈值生效）', () => {
  // b=8 蕴含 officialCorrectCount ≥ 8，所以"8:1 且 official=7"不可达。
  // 用可达的等价形：official=7、b=7、c=0、bothCorrect=0、bothWrong=5。
  const stats = computePairStats(l3Scenario(7, 0, 0, 5), 12)
  assert.equal(stats.officialCorrectCount, 7)
  assert.equal(stats.b, 7)
  assert.equal(stats.c, 0)
  // p = P(Bin(7,.5) ≥ 7) = 1/128 ≈ 0.0078 其实满足统计阈值，但官方合格线先拦下。
  assert.ok(Math.abs(stats.p - 1 / 128) < 1e-12)
  assert.ok(stats.p < DEFAULT_POLICY[3].maxP)
  assert.ok(stats.delta >= DEFAULT_POLICY[3].minDelta)
  const result = confirmDegraded({ stats, level: 3 })
  assert.equal(result.verdict, 'NOT_CONFIRMED')
  assert.deepEqual(result.reasons, ['ALL_PAIRS_VALID', 'OFFICIAL_BELOW_FLOOR'])
})

test('34. maxP 可配置：收紧到 0.02 后 5:0 变 NOT_CONFIRMED、6:0 仍 CONFIRMED', () => {
  const strict = { ...DEFAULT_POLICY[2], maxP: 0.02 }
  const fiveZero = computePairStats(l2Scenario(5, 0, 1, 0), 6)
  const sixZero = computePairStats(l2Scenario(6, 0, 0, 0), 6)
  // 默认 0.05：5:0 确认（与 SPEC §3.3 一致）。
  assert.equal(confirmDegraded({ stats: fiveZero, level: 2 }).verdict, 'CONFIRMED')
  // 收紧到 0.02（更严格的可选策略）：5:0 的 p=0.03125 被拒。
  const strictResult = confirmDegraded({ stats: fiveZero, level: 2, policy: strict })
  assert.equal(strictResult.verdict, 'NOT_CONFIRMED')
  assert.deepEqual(strictResult.reasons, ['ALL_PAIRS_VALID', 'P_TOO_LARGE'])
  assert.equal(confirmDegraded({ stats: sixZero, level: 2, policy: strict }).verdict, 'CONFIRMED')
  // 默认策略本身不得被改动（没有为了"5:0 确认"而放宽任何阈值）。
  assert.equal(DEFAULT_POLICY[2].maxP, 0.05)
  assert.equal(DEFAULT_POLICY[3].maxP, 0.05)
})

test('35. 恢复：n=12 全有效、official=10、b=1 → met:true', () => {
  const stats = computePairStats(l3Scenario(1, 0, 9, 2), 12)
  assert.equal(stats.validPairs, 12)
  assert.equal(stats.officialCorrectCount, 10)
  assert.equal(stats.b, 1)
  const result = confirmRecovery({ stats })
  assert.equal(result.met, true)
  assert.deepEqual(result.reasons, ['OFFICIAL_FLOOR_MET', 'B_WITHIN_LIMIT'])
})

test('36. 恢复：official=10、b=2 → met:false', () => {
  const stats = computePairStats(l3Scenario(2, 0, 8, 2), 12)
  assert.equal(stats.officialCorrectCount, 10)
  assert.equal(stats.b, 2)
  assert.ok(stats.b > RECOVERY_POLICY.maxB)
  const result = confirmRecovery({ stats })
  assert.equal(result.met, false)
  assert.deepEqual(result.reasons, ['OFFICIAL_FLOOR_MET', 'B_EXCEEDS_LIMIT'])
})

test('37. 恢复：validPairs=11 → met:false（INVALID_PAIRS）', () => {
  const outcomes = l3Scenario(1, 0, 9, 2).slice(0, 11)
  const stats = computePairStats(outcomes, 12)
  assert.equal(stats.n, 12)
  assert.equal(stats.validPairs, 11)
  const result = confirmRecovery({ stats })
  assert.equal(result.met, false)
  assert.deepEqual(result.reasons, ['INVALID_PAIRS'])
})

// ---------------------------------------------------------------------------
// 轮次编排（38–44）
// ---------------------------------------------------------------------------

interface TransportLogEntry {
  questionId: string
  route: 'go' | 'official'
}

type AnswerScript = (
  question: ProbeQuestion,
  route: 'go' | 'official',
) => { ok: true; rawOutput: string } | { ok: false; invalidReason: string }

function makeTransport(
  answer: AnswerScript,
  options: { delayMs?: number } = {},
): { transport: ProbeTransport; log: TransportLogEntry[]; state: { active: number; maxActive: number } } {
  const log: TransportLogEntry[] = []
  const state = { active: 0, maxActive: 0 }
  const transport: ProbeTransport = {
    async send(request) {
      log.push({ questionId: request.question.id, route: request.route })
      state.active += 1
      state.maxActive = Math.max(state.maxActive, state.active)
      try {
        if (options.delayMs !== undefined) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, options.delayMs)
          })
        }
        return answer(request.question, request.route)
      } finally {
        state.active -= 1
      }
    },
  }
  return { transport, log, state }
}

/** 按该题期望答案构造必对输出（choice/integer/toolcall 都适用）。 */
function correctAnswer(question: ProbeQuestion): string {
  if (question.answerKind === 'choice') return String(question.expected)
  if (question.answerKind === 'integer') return String(question.expected)
  return JSON.stringify(question.expected)
}

test('38. L1 全对 → PASS，只发 Go 侧 2 次', async () => {
  const round = buildRound({ level: 1, seed: 9001 })
  const { transport, log } = makeTransport((question) => ({ ok: true, rawOutput: correctAnswer(question) }))
  const result = await runRound({ level: 1, round, transport, limits: LIMITS })
  assert.equal(result.l1Verdict, 'PASS')
  assert.equal(result.requestsSent.go, 2)
  assert.equal(result.requestsSent.official, 0)
  assert.equal(result.technicalFailures, 0)
  assert.equal(log.length, 2)
  assert.ok(log.every((entry) => entry.route === 'go'))
})

test('39. L1 全错 → FAIL', async () => {
  const round = buildRound({ level: 1, seed: 9002 })
  const { transport } = makeTransport(() => ({ ok: true, rawOutput: '' }))
  const result = await runRound({ level: 1, round, transport, limits: LIMITS })
  assert.equal(result.l1Verdict, 'FAIL')
  assert.equal(result.outcomes.filter((item) => item.goCorrect === false).length, 2)
  assert.ok(result.outcomes.every((item) => item.goCorrect === false))
})

test('40. L1 一对一错 → INCONCLUSIVE', async () => {
  const round = buildRound({ level: 1, seed: 9003 })
  const firstId = round.goQuestions[0]!.id
  const { transport } = makeTransport((question) => ({
    ok: true,
    rawOutput: question.id === firstId ? correctAnswer(question) : '',
  }))
  const result = await runRound({ level: 1, round, transport, limits: LIMITS })
  assert.equal(result.l1Verdict, 'INCONCLUSIVE')
  assert.equal(result.outcomes.filter((item) => item.goCorrect === true).length, 1)
  assert.equal(result.outcomes.filter((item) => item.goCorrect === false).length, 1)
})

test('41. L1 一题技术失败 → TECHNICAL_FAILURE，该侧记 null + go-invalid', async () => {
  const round = buildRound({ level: 1, seed: 9004 })
  const failId = round.goQuestions[1]!.id
  const { transport } = makeTransport((question) =>
    question.id === failId
      ? { ok: false, invalidReason: 'timeout' }
      : { ok: true, rawOutput: correctAnswer(question) },
  )
  const result = await runRound({ level: 1, round, transport, limits: LIMITS })
  assert.equal(result.l1Verdict, 'TECHNICAL_FAILURE')
  assert.equal(result.technicalFailures, 1)
  const failed = result.outcomes.find((item) => item.questionId === failId)
  assert.ok(failed !== undefined)
  assert.equal(failed.goCorrect, null)
  assert.equal(failed.invalidReason, 'go-invalid')
})

test('42. L2 两侧全对 → n=6、Δ=0、NOT_CONFIRMED（Δ 太小）', async () => {
  const round = buildRound({ level: 2, seed: 9005 })
  const { transport } = makeTransport((question) => ({ ok: true, rawOutput: correctAnswer(question) }))
  const result = await runRound({ level: 2, round, transport, limits: LIMITS })
  assert.ok(result.stats !== undefined)
  assert.equal(result.stats.n, 6)
  assert.equal(result.stats.validPairs, 6)
  assert.equal(result.stats.delta, 0)
  assert.equal(result.stats.p, 1)
  assert.ok(result.confirmation !== undefined)
  assert.equal(result.confirmation.verdict, 'NOT_CONFIRMED')
  assert.ok(result.confirmation.reasons.includes('DELTA_TOO_SMALL'))
})

test('43. runRound 不重试：L2 恰好发出 12 次请求（6 对 × 两侧）', async () => {
  const round = buildRound({ level: 2, seed: 9006 })
  const { transport, log } = makeTransport((question) => ({ ok: true, rawOutput: correctAnswer(question) }))
  const result = await runRound({ level: 2, round, transport, limits: LIMITS })
  assert.equal(log.length, 12, '每对只发一次 Go 与一次官方，不重试')
  assert.equal(result.requestsSent.go, 6)
  assert.equal(result.requestsSent.official, 6)
  assert.equal(log.filter((entry) => entry.route === 'go').length, 6)
  assert.equal(log.filter((entry) => entry.route === 'official').length, 6)
  // 每对内部顺序：先 Go 后官方（同一题、两侧独立）。
  for (const pair of round.pairs) {
    const pairLog = log.filter((entry) => entry.questionId === pair.question.id)
    assert.equal(pairLog.length, 2)
    assert.equal(pairLog[0]!.route, 'go')
    assert.equal(pairLog[1]!.route, 'official')
  }
})

test('44. L3 默认并发上限为 1（同一时刻最多 1 个未完成调用）', async () => {
  const round = buildRound({ level: 3, seed: 9007 })
  const { transport, log, state } = makeTransport(
    (question) => ({ ok: true, rawOutput: correctAnswer(question) }),
    { delayMs: 1 },
  )
  const result = await runRound({ level: 3, round, transport, limits: LIMITS })
  assert.equal(state.maxActive, 1, `L3 默认必须串行，实际最大并发 ${state.maxActive}`)
  assert.equal(log.length, 24)
  assert.equal(result.requestsSent.go, 12)
  assert.equal(result.requestsSent.official, 12)
  assert.equal(result.stats?.n, 12)
  assert.ok(result.recovery !== undefined)
})
