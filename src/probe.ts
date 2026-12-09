/**
 * MQG V1 · Step 5：探针题库、确定性评分与配对统计（纯逻辑层）。
 *
 * 本文件只做三件事，全部离线、无副作用、不碰 DSH 运行时：
 *   1. `buildRound()`：由 `(bankVersion, seed, level)` 合成一轮可复现的探针题；
 *   2. `scoreAnswer()`：对模型输出做**静态**评分（不执行任何内容）；
 *   3. `computePairStats()` / `confirmDegraded()` / `confirmRecovery()`：精确 McNemar
 *      配对统计与三层确认规则；`runRound()` 只做轮次编排，请求由调用方注入。
 *
 * 安全边界：
 *   - 题库内容全部为**虚构**伪代码/模块/工具，不含任何真实库名或 API；
 *   - 评分器绝不 `eval`/`Function`/子进程，只做字符串提取与结构化比较；
 *   - 模型输出原文只在内存中参与评分，**不落盘**；评分证据只含标签级信息。
 *
 * 规格：`SPEC-STEP5.md`（§2 题库、§2.3 评分、§3 统计、§4 编排）。
 */

// ---------------------------------------------------------------------------
// 常量与公共类型
// ---------------------------------------------------------------------------

/** 六类探针题。 */
export type QuestionType =
  | 'code-output'
  | 'bug-localize'
  | 'state-trace'
  | 'dependency-topology'
  | 'tool-call'
  | 'cross-file'

/** 六类的固定顺序（同时用于 L2/L3 的“每类各 N 道”计数）。 */
export const QUESTION_TYPES: readonly QuestionType[] = [
  'code-output',
  'bug-localize',
  'state-trace',
  'dependency-topology',
  'tool-call',
  'cross-file',
]

/** 题库版本。任何会改变题目实例语义的改动都必须递增。 */
export const BANK_VERSION = 1
/** 种子下界（含）。 */
export const MIN_SEED = 0
/** 种子上界（含）= 2^31 - 1。 */
export const MAX_SEED = 2 ** 31 - 1

/**
 * 所有题共用的最小固定系统提示（§2.2）。
 *
 * 不得含有“这是测试/你在被监控”之类元信息，避免改变模型行为。
 */
export const PROBE_SYSTEM_PROMPT = [
  '你是一个严格的代码推理基准。只回答最终答案，不要解释。',
  '选择题只输出一个选项字母；数值题只输出一个整数；工具调用题只输出一个 JSON 对象。',
].join('\n')

/** 一道探针题。`id` 稳定可复现：`${bankVersion}:${type}:${index}`。 */
export interface ProbeQuestion {
  id: string
  type: QuestionType
  /** 完整题面（合成内容 + 最小固定上下文）。 */
  prompt: string
  answerKind: 'choice' | 'integer' | 'toolcall'
  /** 期望答案。choice='B' / integer=42 / toolcall=结构化对象。 */
  expected: string | number | Record<string, unknown>
  /** 给评分器的额外约束（toolcall 用）。 */
  constraints?: { requiredKeys: string[]; allowedValues?: Record<string, string[]> }
  /** 判分说明（**不含**答案正文，只写规则）。 */
  scoringRule: string
}

/** 配对轮里的一题。 */
export interface ProbePair {
  question: ProbeQuestion
  pairIndex: number
}

/** 一轮探针（可复现）。 */
export interface ProbeRound {
  bankVersion: number
  seed: number
  level: 1 | 2 | 3
  /** L1 也是 2 个 pair，但只有 Go 侧。 */
  pairs: ProbePair[]
  /** L1: 2 题（不同类）；L2: 6；L3: 12。 */
  goQuestions: ProbeQuestion[]
  /** L1: []；L2/L3 与 `goQuestions` 一一对应（同一题、同一 id）。 */
  officialQuestions: ProbeQuestion[]
}

// ---------------------------------------------------------------------------
// 确定性 PRNG（mulberry32 + FNV-1a 种子派生）
// ---------------------------------------------------------------------------

/** 32 位混合器（FNV 结果再雪崩一次，避免相邻种子产出相似序列）。 */
function mix32(value: number): number {
  let x = value >>> 0
  x ^= x >>> 16
  x = Math.imul(x, 0x21f0aaad)
  x ^= x >>> 15
  x = Math.imul(x, 0x735a2d97)
  x ^= x >>> 15
  return x >>> 0
}

/** FNV-1a 32 位字符串哈希。 */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** 由若干键派生 32 位种子（同键必然同种子，与调用顺序无关）。 */
function deriveSeed(parts: readonly (string | number)[]): number {
  return mix32(fnv1a(parts.join('|')))
}

/** 确定性随机数发生器接口。 */
interface Rng {
  /** [0, 1) 均匀分布。 */
  next(): number
  /** 闭区间整数 [min, max]。 */
  int(min: number, max: number): number
  /** 均匀取一个元素。 */
  pick<T>(items: readonly T[]): T
  /** 返回打乱后的新数组（不修改入参）。 */
  shuffle<T>(items: readonly T[]): T[]
}

/**
 * mulberry32。同一 seed 必然产出同一序列；**绝不**使用 `Math.random`。
 */
function makeRng(seed: number): Rng {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (min: number, max: number): number => {
    if (max <= min) return min
    return min + Math.floor(next() * (max - min + 1))
  }
  const pick = <T,>(items: readonly T[]): T => {
    if (items.length === 0) throw new RangeError('pick() 需要非空数组')
    return items[int(0, items.length - 1)]!
  }
  const shuffle = <T,>(items: readonly T[]): T[] => {
    const out = items.slice()
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = int(0, i)
      const temp = out[i]!
      out[i] = out[j]!
      out[j] = temp
    }
    return out
  }
  return { next, int, pick, shuffle }
}

// ---------------------------------------------------------------------------
// 评分规则文案（只写规则，不含答案正文）
// ---------------------------------------------------------------------------

const CHOICE_SCORING_RULE =
  '从输出中提取独立出现的大写选项字母（A–F）；出现两个及以上不同字母记为 ambiguous 并判错；' +
  '恰好一个字母时与该题期望字母比较。'

const INTEGER_SCORING_RULE =
  '从输出中提取第一个独立整数（可带负号）；出现多个不同整数记为 ambiguous 并判错；' +
  '无整数或空输出记为 no-answer-found；提取值与期望整数精确比较。'

const TOOLCALL_SCORING_RULE =
  '去掉 Markdown 代码围栏后按括号配对取第一个 JSON 对象并解析；缺必填键→missing-required-key，' +
  '类型不符→wrong-type，枚举不符→invalid-enum-value，多余键忽略；所有必填键的值与期望完全一致才记 match。'

// ---------------------------------------------------------------------------
// 题目模板的类型
// ---------------------------------------------------------------------------

/** 模板产出的草稿（`id`/`type` 由外层补齐）。 */
interface TemplateDraft {
  prompt: string
  answerKind: ProbeQuestion['answerKind']
  expected: string | number | Record<string, unknown>
  constraints?: ProbeQuestion['constraints']
  scoringRule: string
}

type TemplateBuilder = (rng: Rng) => TemplateDraft

// ---------------------------------------------------------------------------
// 1) code-output：给一段 8–20 行伪代码，问输出整数
// ---------------------------------------------------------------------------

function codeOutputPrompt(code: string): string {
  return [
    '阅读下面的伪代码，回答最后的 `print` 会输出哪个整数。',
    '只输出该整数，不要解释。',
    '',
    '```text',
    code,
    '```',
  ].join('\n')
}

const codeOutputTemplates: readonly TemplateBuilder[] = [
  // 1. 递减步长的倍增累加
  (rng) => {
    const base = rng.int(1, 9)
    let total = base
    for (let step = 3; step > 0; step -= 1) total = total * 2 + step
    const code = [
      'fn delta(base) {',
      '  total = base',
      '  step = 3',
      '  while (step > 0) {',
      '    total = total * 2 + step',
      '    step = step - 1',
      '  }',
      '  return total',
      '}',
      `print delta(${base})`,
    ].join('\n')
    return { prompt: codeOutputPrompt(code), answerKind: 'integer', expected: total, scoringRule: INTEGER_SCORING_RULE }
  },
  // 2. 乘加后取模
  (rng) => {
    const seed = rng.int(3, 20)
    let acc = seed
    for (let i = 0; i < 5; i += 1) {
      acc = acc * 3 + i
      acc = acc % 97
    }
    const code = [
      'fn wrap(seed) {',
      '  acc = seed',
      '  for (i = 0; i < 5; i = i + 1) {',
      '    acc = acc * 3 + i',
      '    acc = acc % 97',
      '  }',
      '  return acc',
      '}',
      `print wrap(${seed})`,
    ].join('\n')
    return { prompt: codeOutputPrompt(code), answerKind: 'integer', expected: acc, scoringRule: INTEGER_SCORING_RULE }
  },
  // 3. 等差数列求和
  (rng) => {
    const n = rng.int(4, 9)
    let total = 0
    for (let i = 1; i <= n; i += 1) total += i * 2
    const code = [
      'fn tally(n) {',
      '  total = 0',
      '  i = 1',
      '  while (i <= n) {',
      '    total = total + i * 2',
      '    i = i + 1',
      '  }',
      '  return total',
      '}',
      `print tally(${n})`,
    ].join('\n')
    return { prompt: codeOutputPrompt(code), answerKind: 'integer', expected: total, scoringRule: INTEGER_SCORING_RULE }
  },
  // 4. 双重循环计数
  (rng) => {
    const rows = rng.int(3, 5)
    const cols = rng.int(3, 6)
    let hits = 0
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        if ((r + c) % 3 === 0) hits += 1
      }
    }
    const code = [
      'fn grid(rows, cols) {',
      '  hits = 0',
      '  for (r = 0; r < rows; r = r + 1) {',
      '    for (c = 0; c < cols; c = c + 1) {',
      '      if ((r + c) % 3 == 0) {',
      '        hits = hits + 1',
      '      }',
      '    }',
      '  }',
      '  return hits',
      '}',
      `print grid(${rows}, ${cols})`,
    ].join('\n')
    return { prompt: codeOutputPrompt(code), answerKind: 'integer', expected: hits, scoringRule: INTEGER_SCORING_RULE }
  },
  // 5. 条件累加后取长度
  (rng) => {
    const n = rng.int(6, 12)
    let count = 0
    for (let k = 1; k <= n; k += 1) if (k % 2 === 0) count += 1
    const code = [
      'fn grow(n) {',
      '  box = []',
      '  k = 1',
      '  while (k <= n) {',
      '    if (k % 2 == 0) {',
      '      box = append(box, k)',
      '    }',
      '    k = k + 1',
      '  }',
      '  return length(box)',
      '}',
      `print grow(${n})`,
    ].join('\n')
    return { prompt: codeOutputPrompt(code), answerKind: 'integer', expected: count, scoringRule: INTEGER_SCORING_RULE }
  },
  // 6. 递归求和
  (rng) => {
    const n = rng.int(5, 9)
    let total = 0
    for (let value = n; value > 0; value -= 2) total += value
    const code = [
      'fn chain(n) {',
      '  if (n <= 0) {',
      '    return 0',
      '  }',
      '  return n + chain(n - 2)',
      '}',
      `print chain(${n})`,
    ].join('\n')
    return { prompt: codeOutputPrompt(code), answerKind: 'integer', expected: total, scoringRule: INTEGER_SCORING_RULE }
  },
  // 7. 双变量滚动
  (rng) => {
    const seed = rng.int(2, 12)
    let a = seed
    let b = seed + 3
    for (let i = 0; i < 4; i += 1) {
      const t = a + b
      a = b
      b = t % 31
    }
    const code = [
      'fn fold(seed) {',
      '  a = seed',
      '  b = seed + 3',
      '  for (i = 0; i < 4; i = i + 1) {',
      '    t = a + b',
      '    a = b',
      '    b = t % 31',
      '  }',
      '  return a',
      '}',
      `print fold(${seed})`,
    ].join('\n')
    return { prompt: codeOutputPrompt(code), answerKind: 'integer', expected: a, scoringRule: INTEGER_SCORING_RULE }
  },
  // 8. 提前 break 的扫描
  (rng) => {
    const limit = rng.int(8, 20)
    const n = rng.int(6, 12)
    let total = 0
    let i = 0
    while (i < n) {
      total += i
      if (total > limit) break
      i += 1
    }
    const code = [
      'fn scan(n) {',
      '  total = 0',
      '  i = 0',
      '  while (i < n) {',
      '    total = total + i',
      `    if (total > ${limit}) {`,
      '      break',
      '    }',
      '    i = i + 1',
      '  }',
      '  return i',
      '}',
      `print scan(${n})`,
    ].join('\n')
    return { prompt: codeOutputPrompt(code), answerKind: 'integer', expected: i, scoringRule: INTEGER_SCORING_RULE }
  },
]

// ---------------------------------------------------------------------------
// 2) bug-localize：单一缺陷 + 4 个行号候选 → 选项字母
// ---------------------------------------------------------------------------

/** 候选行：排除花括号行与函数头/print 行，让选项看起来都“像一行代码”。 */
function isCandidateLine(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length === 0) return false
  if (trimmed === '{' || trimmed === '}') return false
  if (/^(fn|print)\b/.test(trimmed)) return false
  return true
}

/**
 * 由“目标 + 带缺陷的代码行 + 缺陷行号”构造一道选择题。
 *
 * 其余各行的正确版本只存在于生成器里，题面只展示带缺陷的代码；
 * 期望答案是缺陷行在打乱后候选中的字母。
 */
function buildBugQuestion(rng: Rng, goal: string, lines: string[], defectLine: number): TemplateDraft {
  const labels = ['A', 'B', 'C', 'D']
  const pool = lines
    .map((_, i) => i + 1)
    .filter((n) => n !== defectLine && isCandidateLine(lines[n - 1]!))
  const others = rng.shuffle(pool).slice(0, 3)
  if (others.length < 3) throw new Error('bug-localize 候选行不足')
  const choices = rng.shuffle([defectLine, ...others])
  const expectedIndex = choices.indexOf(defectLine)
  const width = String(lines.length).length
  const numbered = lines.map((line, i) => `${String(i + 1).padStart(width)} | ${line}`)
  const options = choices.map((line, i) => `${labels[i]}. 第 ${line} 行`)
  const prompt = [
    `目标：${goal}`,
    '',
    '下面这段伪代码里恰好有一行与目标不符，其余各行都符合目标。找出这一行。',
    '',
    '```text',
    ...numbered,
    '```',
    '',
    ...options,
    '',
    '只输出选项字母，不要解释。',
  ].join('\n')
  return { prompt, answerKind: 'choice', expected: labels[expectedIndex]!, scoringRule: CHOICE_SCORING_RULE }
}

/** 伪代码里“最大值”题：确认把 `>` 换成 `<` 后行为确实变了，否则退回固定样例。 */
function largestExample(rng: Rng): number[] {
  const candidate = rng.shuffle([rng.int(1, 5), rng.int(6, 9), rng.int(2, 8), rng.int(3, 7)])
  const mutatedBest = (box: readonly number[]): number => {
    let best = box[0]!
    for (let i = 1; i < box.length; i += 1) if (box[i]! < best) best = box[i]!
    return best
  }
  const realBest = Math.max(...candidate)
  if (mutatedBest(candidate) !== realBest) return candidate
  return [4, 9, 2, 7]
}

const bugLocalizeTemplates: readonly TemplateBuilder[] = [
  // 1. 求和行被写成 i * 2
  (rng) => {
    const n = rng.int(3, 7)
    const lines = [
      'fn tally(n) {',
      '  total = 0',
      '  i = 1',
      '  while (i <= n) {',
      '    total = total + i * 2',
      '    i = i + 1',
      '  }',
      '  return total',
      '}',
      `print tally(${n})`,
    ]
    return buildBugQuestion(rng, '返回从 1 到 n 的所有整数之和。', lines, 5)
  },
  // 2. 连乘被写成连加
  (rng) => {
    const n = rng.int(3, 6)
    const lines = [
      'fn product(n) {',
      '  acc = 1',
      '  i = 1',
      '  while (i <= n) {',
      '    acc = acc + i',
      '    i = i + 1',
      '  }',
      '  return acc',
      '}',
      `print product(${n})`,
    ]
    return buildBugQuestion(rng, '返回从 1 到 n 的所有整数的乘积。', lines, 5)
  },
  // 3. 最大值比较方向反了
  (rng) => {
    const box = largestExample(rng)
    const lines = [
      'fn largest(box) {',
      '  best = box[0]',
      '  i = 1',
      '  while (i < length(box)) {',
      '    if (box[i] < best) {',
      '      best = box[i]',
      '    }',
      '    i = i + 1',
      '  }',
      '  return best',
      '}',
      `print largest([${box.join(', ')}])`,
    ]
    return buildBugQuestion(rng, '返回列表 box 中的最大元素（box 非空）。', lines, 5)
  },
  // 4. 偶数判定写反，且 n 取奇数，计数必然不同
  (rng) => {
    const n = rng.pick([7, 9, 11])
    const lines = [
      'fn evens(n) {',
      '  count = 0',
      '  i = 0',
      '  while (i < n) {',
      '    if (i % 2 == 1) {',
      '      count = count + 1',
      '    }',
      '    i = i + 1',
      '  }',
      '  return count',
      '}',
      `print evens(${n})`,
    ]
    return buildBugQuestion(rng, '统计 0 到 n - 1 中偶数的个数。', lines, 5)
  },
  // 5. 整除循环的边界写错
  (rng) => {
    const a = rng.int(10, 40)
    const b = rng.int(2, 7)
    const lines = [
      'fn divide(a, b) {',
      '  q = 0',
      '  r = a',
      '  while (r > b) {',
      '    r = r - b',
      '    q = q + 1',
      '  }',
      '  return q',
      '}',
      `print divide(${a}, ${b})`,
    ]
    return buildBugQuestion(rng, '返回整数除法 a 除以 b 的商（b > 0，向下取整）。', lines, 4)
  },
  // 6. 循环体里取错下标
  (rng) => {
    const box = rng.shuffle([rng.int(1, 9), rng.int(2, 8), rng.int(3, 7)])
    const lines = [
      'fn sumAll(box) {',
      '  total = 0',
      '  i = 0',
      '  while (i < length(box)) {',
      '    total = total + box[0]',
      '    i = i + 1',
      '  }',
      '  return total',
      '}',
      `print sumAll([${box.join(', ')}])`,
    ]
    return buildBugQuestion(rng, '返回列表 box 中所有元素之和。', lines, 5)
  },
  // 7. 平方和写成二倍和
  (rng) => {
    const n = rng.int(2, 5)
    const lines = [
      'fn squares(n) {',
      '  total = 0',
      '  i = 1',
      '  while (i <= n) {',
      '    total = total + i + i',
      '    i = i + 1',
      '  }',
      '  return total',
      '}',
      `print squares(${n})`,
    ]
    return buildBugQuestion(rng, '返回从 1 到 n 的所有整数的平方和。', lines, 5)
  },
  // 8. “不小于”写成“大于”
  (rng) => {
    const limit = rng.int(3, 6)
    const extra = limit + rng.int(1, 3)
    const box = rng.shuffle([rng.int(1, 2), limit, extra])
    const lines = [
      'fn firstAtLeast(box, limit) {',
      '  i = 0',
      '  while (i < length(box)) {',
      '    if (box[i] > limit) {',
      '      return i',
      '    }',
      '    i = i + 1',
      '  }',
      '  return -1',
      '}',
      `print firstAtLeast([${box.join(', ')}], ${limit})`,
    ]
    return buildBugQuestion(rng, '返回列表 box 中第一个不小于 limit 的元素的索引；不存在时返回 -1。', lines, 4)
  },
]

// ---------------------------------------------------------------------------
// 3) state-trace：5–8 步数组/栈/队列变换，问某个整数
// ---------------------------------------------------------------------------

type TraceOp =
  | { kind: 'push'; value: number }
  | { kind: 'pop' }
  | { kind: 'shift' }
  | { kind: 'set'; index: number; value: number }
  | { kind: 'swap'; a: number; b: number }
  | { kind: 'insert'; index: number; value: number }

const TRACE_LEGEND =
  '约定：push v 追加到末尾；pop 删除末尾；shift 删除开头；set i v 覆盖索引 i；' +
  'swap i j 交换两个索引；insert i v 在索引 i 之前插入，原位置及之后的元素后移。索引从 0 开始。'

/** 执行一步变换（唯一实现，题面语义与期望值都由它决定）。 */
function applyTraceOp(box: number[], op: TraceOp): void {
  switch (op.kind) {
    case 'push':
      box.push(op.value)
      return
    case 'pop':
      if (box.length > 0) box.pop()
      return
    case 'shift':
      if (box.length > 0) box.shift()
      return
    case 'set':
      if (op.index >= 0 && op.index < box.length) box[op.index] = op.value
      return
    case 'swap': {
      if (op.a >= 0 && op.b >= 0 && op.a < box.length && op.b < box.length) {
        const temp = box[op.a]!
        box[op.a] = box[op.b]!
        box[op.b] = temp
      }
      return
    }
    case 'insert':
      if (op.index >= 0 && op.index <= box.length) box.splice(op.index, 0, op.value)
      return
  }
}

function renderTraceOp(op: TraceOp): string {
  switch (op.kind) {
    case 'push':
      return `push ${op.value}`
    case 'pop':
      return 'pop'
    case 'shift':
      return 'shift'
    case 'set':
      return `set ${op.index} ${op.value}`
    case 'swap':
      return `swap ${op.a} ${op.b}`
    case 'insert':
      return `insert ${op.index} ${op.value}`
  }
}

function tracePrompt(initial: readonly number[], ops: readonly TraceOp[], question: string): string {
  return [
    '阅读下面的状态变换序列，回答最后的整数问题。',
    '',
    `初始数组 box（从左到右）：[${initial.join(', ')}]`,
    '',
    '依次执行以下步骤：',
    ...ops.map((op, i) => `${i + 1}) ${renderTraceOp(op)}`),
    '',
    TRACE_LEGEND,
    '',
    question,
    '只输出该整数，不要解释。',
  ].join('\n')
}

/** 累积 5–8 步变换；`build` 负责在给定状态下产出一个合法操作。 */
function makeTraceCase(
  rng: Rng,
  initial: number[],
  build: (box: readonly number[]) => TraceOp,
): { initial: number[]; ops: TraceOp[]; box: number[] } {
  const steps = rng.int(5, 8)
  const ops: TraceOp[] = []
  const box = initial.slice()
  for (let s = 0; s < steps; s += 1) {
    const op = build(box)
    ops.push(op)
    applyTraceOp(box, op)
  }
  return { initial, ops, box }
}

const stateTraceTemplates: readonly TemplateBuilder[] = [
  // 1. 栈式 push/pop，问某索引元素
  (rng) => {
    const initial = [rng.int(0, 9), rng.int(0, 9)]
    const { ops, box } = makeTraceCase(rng, initial, (current) =>
      current.length > 1 && rng.int(0, 2) === 0
        ? { kind: 'pop' }
        : { kind: 'push', value: rng.int(1, 9) },
    )
    const k = rng.int(0, box.length - 1)
    return {
      prompt: tracePrompt(initial, ops, `执行完第 ${ops.length} 步后，box 中索引 ${k} 处的元素是多少？`),
      answerKind: 'integer',
      expected: box[k]!,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 2. 队列式 push/shift，问某索引元素
  (rng) => {
    const initial = [rng.int(0, 9), rng.int(0, 9)]
    const { ops, box } = makeTraceCase(rng, initial, (current) =>
      current.length > 1 && rng.int(0, 2) === 0
        ? { kind: 'shift' }
        : { kind: 'push', value: rng.int(1, 9) },
    )
    const k = rng.int(0, box.length - 1)
    return {
      prompt: tracePrompt(initial, ops, `执行完第 ${ops.length} 步后，box 中索引 ${k} 处的元素是多少？`),
      answerKind: 'integer',
      expected: box[k]!,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 3. 连续 set，问总和
  (rng) => {
    const initial = [rng.int(0, 9), rng.int(0, 9), rng.int(0, 9)]
    const { ops, box } = makeTraceCase(rng, initial, (current) => ({
      kind: 'set',
      index: rng.int(0, current.length - 1),
      value: rng.int(0, 9),
    }))
    const total = box.reduce((sum, value) => sum + value, 0)
    return {
      prompt: tracePrompt(initial, ops, `执行完第 ${ops.length} 步后，box 中所有元素之和是多少？`),
      answerKind: 'integer',
      expected: total,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 4. 连续 swap，问某索引元素
  (rng) => {
    const initial = [rng.int(0, 9), rng.int(0, 9), rng.int(0, 9)]
    const { ops, box } = makeTraceCase(rng, initial, () => {
      const a = rng.int(0, 2)
      let b = rng.int(0, 2)
      if (b === a) b = (a + 1) % 3
      return { kind: 'swap', a, b }
    })
    const k = rng.int(0, 2)
    return {
      prompt: tracePrompt(initial, ops, `执行完第 ${ops.length} 步后，box 中索引 ${k} 处的元素是多少？`),
      answerKind: 'integer',
      expected: box[k]!,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 5. 重复 push，问某个值出现几次
  (rng) => {
    const initial = [rng.int(1, 5)]
    const { ops, box } = makeTraceCase(rng, initial, () => ({ kind: 'push', value: rng.int(1, 5) }))
    const value = rng.pick([...new Set(box)])
    const count = box.filter((item) => item === value).length
    return {
      prompt: tracePrompt(initial, ops, `执行完第 ${ops.length} 步后，box 中值等于 ${value} 的元素有几个？`),
      answerKind: 'integer',
      expected: count,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 6. push/pop/insert 混合，问长度
  (rng) => {
    const initial = [rng.int(0, 9), rng.int(0, 9)]
    const { ops, box } = makeTraceCase(rng, initial, (current) => {
      const choice = rng.int(0, 2)
      if (choice === 0) return { kind: 'push', value: rng.int(1, 9) }
      if (choice === 1 && current.length > 1) return { kind: 'pop' }
      return { kind: 'insert', index: rng.int(0, current.length), value: rng.int(1, 9) }
    })
    return {
      prompt: tracePrompt(initial, ops, `执行完第 ${ops.length} 步后，box 的长度是多少？`),
      answerKind: 'integer',
      expected: box.length,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 7. set 后问某索引元素
  (rng) => {
    const initial = [rng.int(0, 9), rng.int(0, 9), rng.int(0, 9)]
    const { ops, box } = makeTraceCase(rng, initial, (current) => ({
      kind: 'set',
      index: rng.int(0, current.length - 1),
      value: rng.int(0, 9),
    }))
    const k = rng.int(0, 2)
    return {
      prompt: tracePrompt(initial, ops, `执行完第 ${ops.length} 步后，box 中索引 ${k} 处的元素是多少？`),
      answerKind: 'integer',
      expected: box[k]!,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 8. insert 后问某索引元素
  (rng) => {
    const initial = [rng.int(0, 9), rng.int(0, 9)]
    const { ops, box } = makeTraceCase(rng, initial, (current) => ({
      kind: 'insert',
      index: rng.int(0, current.length),
      value: rng.int(1, 9),
    }))
    const k = rng.int(0, box.length - 1)
    return {
      prompt: tracePrompt(initial, ops, `执行完第 ${ops.length} 步后，box 中索引 ${k} 处的元素是多少？`),
      answerKind: 'integer',
      expected: box[k]!,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
]

// ---------------------------------------------------------------------------
// 4) dependency-topology：4–6 个虚构模块的 DAG
// ---------------------------------------------------------------------------

interface MiniGraph {
  modules: string[]
  /** from 依赖 to（边从较大下标指向较小下标，保证无环）。 */
  edges: { from: string; to: string }[]
}

function buildMiniGraph(rng: Rng): MiniGraph {
  const count = rng.int(4, 6)
  const modules = 'abcdef'
    .slice(0, count)
    .split('')
    .map((letter) => `node-${letter}`)
  const pairs: [number, number][] = []
  for (let fromIndex = 1; fromIndex < count; fromIndex += 1) {
    for (let toIndex = 0; toIndex < fromIndex; toIndex += 1) pairs.push([fromIndex, toIndex])
  }
  const target = rng.int(4, Math.max(4, pairs.length))
  const chosen = rng.shuffle(pairs).slice(0, Math.min(target, pairs.length))
  const edges = chosen.map(([fromIndex, toIndex]) => ({
    from: modules[fromIndex]!,
    to: modules[toIndex]!,
  }))
  return { modules, edges }
}

function depsOf(graph: MiniGraph, module: string): string[] {
  return graph.edges.filter((edge) => edge.from === module).map((edge) => edge.to)
}

function transitiveDeps(graph: MiniGraph, module: string): Set<string> {
  const seen = new Set<string>()
  const stack = depsOf(graph, module).slice()
  while (stack.length > 0) {
    const next = stack.pop()!
    if (seen.has(next)) continue
    seen.add(next)
    for (const dep of depsOf(graph, next)) if (!seen.has(dep)) stack.push(dep)
  }
  return seen
}

/** 最长依赖链的模块数（单个模块记为 1）。 */
function longestChain(graph: MiniGraph): number {
  const memo = new Map<string, number>()
  const visit = (module: string): number => {
    const cached = memo.get(module)
    if (cached !== undefined) return cached
    const deps = depsOf(graph, module)
    const value = deps.length === 0 ? 1 : 1 + Math.max(...deps.map(visit))
    memo.set(module, value)
    return value
  }
  return Math.max(...graph.modules.map(visit))
}

/** 从某模块向下到叶子的最长路径边数。 */
function longestPathEdges(graph: MiniGraph, module: string): number {
  const deps = depsOf(graph, module)
  if (deps.length === 0) return 0
  return 1 + Math.max(...deps.map((dep) => longestPathEdges(graph, dep)))
}

function sortedEdges(graph: MiniGraph): string[] {
  return [...graph.edges]
    .sort((a, b) => {
      if (a.from !== b.from) return a.from < b.from ? -1 : 1
      if (a.to !== b.to) return a.to < b.to ? -1 : 1
      return 0
    })
    .map((edge) => `${edge.from} -> ${edge.to}`)
}

function dependencyPrompt(graph: MiniGraph, question: string): string {
  return [
    '下面是一组虚构模块之间的依赖关系，`u -> v` 表示模块 u 依赖模块 v（u 直接调用 v）。',
    '',
    '```text',
    ...sortedEdges(graph),
    '```',
    '',
    question,
    '只输出一个整数，不要解释。',
  ].join('\n')
}

/** 领取一个“有依赖”的模块，用于问传递依赖；没有则退回任意模块。 */
function pickModuleWithDeps(rng: Rng, graph: MiniGraph): string {
  const withDeps = graph.modules.filter((module) => depsOf(graph, module).length > 0)
  return withDeps.length > 0 ? rng.pick(withDeps) : rng.pick(graph.modules)
}

const dependencyTemplates: readonly TemplateBuilder[] = [
  // 1. 传递依赖数量
  (rng) => {
    const graph = buildMiniGraph(rng)
    const module = pickModuleWithDeps(rng, graph)
    const expected = transitiveDeps(graph, module).size
    return {
      prompt: dependencyPrompt(graph, `模块 ${module} 一共有多少个直接或间接依赖（传递依赖）？`),
      answerKind: 'integer',
      expected,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 2. 直接依赖数量
  (rng) => {
    const graph = buildMiniGraph(rng)
    const module = pickModuleWithDeps(rng, graph)
    return {
      prompt: dependencyPrompt(graph, `模块 ${module} 有多少个直接依赖？`),
      answerKind: 'integer',
      expected: depsOf(graph, module).length,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 3. 字典序拓扑顺序中的位置（1-based）
  (rng) => {
    const graph = buildMiniGraph(rng)
    const module = rng.pick(graph.modules)
    const position = graph.modules.indexOf(module) + 1
    return {
      prompt: dependencyPrompt(
        graph,
        '按“被依赖者必须先出现、同时可选时取字典序最小者”的规则做拓扑排序。' +
          `模块 ${module} 排在第几位（从 1 开始计数）？`,
      ),
      answerKind: 'integer',
      expected: position,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 4. 直接反向依赖（有多少模块直接依赖它）
  (rng) => {
    const graph = buildMiniGraph(rng)
    const module = rng.pick(graph.modules)
    const expected = graph.edges.filter((edge) => edge.to === module).length
    return {
      prompt: dependencyPrompt(graph, `有多少个模块直接依赖模块 ${module}？`),
      answerKind: 'integer',
      expected,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 5. 整张图最长依赖链的模块数
  (rng) => {
    const graph = buildMiniGraph(rng)
    return {
      prompt: dependencyPrompt(graph, '整张依赖图里最长的一条依赖链包含多少个模块（按模块数计，单个模块算 1）？'),
      answerKind: 'integer',
      expected: longestChain(graph),
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 6. 没有依赖的模块数量
  (rng) => {
    const graph = buildMiniGraph(rng)
    const expected = graph.modules.filter((module) => depsOf(graph, module).length === 0).length
    return {
      prompt: dependencyPrompt(graph, '有多少个模块没有任何依赖（出度为 0）？'),
      answerKind: 'integer',
      expected,
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 7. 从某模块到叶子的最长路径边数（优先选有依赖的模块，避免平凡 0）
  (rng) => {
    const graph = buildMiniGraph(rng)
    const module = pickModuleWithDeps(rng, graph)
    return {
      prompt: dependencyPrompt(
        graph,
        `从模块 ${module} 出发沿依赖边向下走到某个叶子模块（无依赖的模块），最长的路径有几条边？`,
      ),
      answerKind: 'integer',
      expected: longestPathEdges(graph, module),
      scoringRule: INTEGER_SCORING_RULE,
    }
  },
  // 8. 合法拓扑顺序选择（多选一）
  (rng) => {
    const graph = buildMiniGraph(rng)
    const labels = ['A', 'B', 'C', 'D']
    const base = graph.modules.slice()
    const swapped = rng.shuffle(graph.edges).slice(0, 3)
    const invalidOrders = swapped.map((edge) => {
      const order = base.slice()
      const i = order.indexOf(edge.from)
      const j = order.indexOf(edge.to)
      const temp = order[i]!
      order[i] = order[j]!
      order[j] = temp
      return order
    })
    if (invalidOrders.length < 3) throw new Error('dependency-topology 边数不足，无法构造 4 个选项')
    const optionOrders = rng.shuffle([base, ...invalidOrders])
    const expectedIndex = optionOrders.findIndex((order) => order === base)
    const options = optionOrders.map((order, i) => `${labels[i]}. ${order.join(', ')}`)
    const prompt = [
      '下面是一组虚构模块之间的依赖关系，`u -> v` 表示模块 u 依赖模块 v。',
      '',
      '```text',
      ...sortedEdges(graph),
      '```',
      '',
      '下面哪个选项是合法的拓扑顺序？（被依赖的模块必须排在依赖它的模块之前）',
      '',
      ...options,
      '',
      '只输出选项字母，不要解释。',
    ].join('\n')
    return {
      prompt,
      answerKind: 'choice',
      expected: labels[expectedIndex]!,
      scoringRule: CHOICE_SCORING_RULE,
    }
  },
]

// ---------------------------------------------------------------------------
// 5) tool-call：虚构工具 schema + 自然语言任务 → 单个 JSON 对象
// ---------------------------------------------------------------------------

interface ToolParamSpec {
  name: string
  description: string
}

interface ToolQuestionSpec {
  tool: string
  params: ToolParamSpec[]
  task: string
  expected: Record<string, unknown>
  requiredKeys: string[]
  allowedValues?: Record<string, string[]>
}

function toolCallQuestion(spec: ToolQuestionSpec): TemplateDraft {
  const schemaLines = spec.params.map((param) => `- ${param.name}：${param.description}`)
  const prompt = [
    `虚拟工具 \`${spec.tool}\` 的参数如下（工具与参数均为虚构）：`,
    '',
    '```text',
    ...schemaLines,
    '```',
    '',
    `任务：${spec.task}`,
    '',
    '只输出一个 JSON 对象作为调用参数，必须包含全部必填键；不要输出其它文字。',
  ].join('\n')
  return {
    prompt,
    answerKind: 'toolcall',
    expected: spec.expected,
    constraints: spec.allowedValues === undefined
      ? { requiredKeys: spec.requiredKeys }
      : { requiredKeys: spec.requiredKeys, allowedValues: spec.allowedValues },
    scoringRule: TOOLCALL_SCORING_RULE,
  }
}

const toolCallTemplates: readonly TemplateBuilder[] = [
  // 1. shelf.place
  (rng) => {
    const slot = rng.pick(['north', 'south', 'east'] as const)
    const units = rng.int(2, 9)
    const box = `crate-${rng.int(1, 9)}`
    return toolCallQuestion({
      tool: 'shelf.place',
      params: [
        { name: 'slot', description: '字符串，必须是 "north"、"south"、"east" 之一（必填）' },
        { name: 'box', description: '字符串，盒子名称（必填）' },
        { name: 'units', description: '整数，盒子里的件数（必填）' },
      ],
      task: `把名称为 ${box} 的盒子放到 ${slot} 架子上，件数记为 ${units}。`,
      expected: { slot, box, units },
      requiredKeys: ['slot', 'box', 'units'],
      allowedValues: { slot: ['north', 'south', 'east'] },
    })
  },
  // 2. ledger.append
  (rng) => {
    const account = rng.pick(['alpha', 'beta', 'gamma'] as const)
    const amount = rng.int(10, 90)
    const memo = `memo-${rng.int(1, 5)}`
    return toolCallQuestion({
      tool: 'ledger.append',
      params: [
        { name: 'account', description: '字符串，必须是 "alpha"、"beta"、"gamma" 之一（必填）' },
        { name: 'amount', description: '整数，记账金额（必填）' },
        { name: 'memo', description: '字符串，备注标签（必填）' },
      ],
      task: `给账户 ${account} 追加一笔金额 ${amount} 的记录，备注写成 ${memo}。`,
      expected: { account, amount, memo },
      requiredKeys: ['account', 'amount', 'memo'],
      allowedValues: { account: ['alpha', 'beta', 'gamma'] },
    })
  },
  // 3. beacon.emit
  (rng) => {
    const channel = rng.pick(['red', 'blue'] as const)
    const level = rng.int(1, 5)
    const label = `pulse-${rng.int(1, 9)}`
    return toolCallQuestion({
      tool: 'beacon.emit',
      params: [
        { name: 'channel', description: '字符串，必须是 "red" 或 "blue"（必填）' },
        { name: 'level', description: '整数，信号等级（必填）' },
        { name: 'label', description: '字符串，信号标签（必填）' },
      ],
      task: `在 ${channel} 频道发出等级为 ${level} 的信号，标签为 ${label}。`,
      expected: { channel, level, label },
      requiredKeys: ['channel', 'level', 'label'],
      allowedValues: { channel: ['red', 'blue'] },
    })
  },
  // 4. vault.claim
  (rng) => {
    const mode = rng.pick(['read', 'write'] as const)
    const slots = rng.int(1, 4)
    const token = `token-${rng.int(10, 99)}`
    return toolCallQuestion({
      tool: 'vault.claim',
      params: [
        { name: 'token', description: '字符串，凭据标签（必填）' },
        { name: 'slots', description: '整数，占用的槽位数量（必填）' },
        { name: 'mode', description: '字符串，必须是 "read" 或 "write"（必填）' },
      ],
      task: `用 ${token} 申请 ${slots} 个槽位，模式为 ${mode}。`,
      expected: { token, slots, mode },
      requiredKeys: ['token', 'slots', 'mode'],
      allowedValues: { mode: ['read', 'write'] },
    })
  },
  // 5. lane.route
  (rng) => {
    const lane = rng.pick(['left', 'right'] as const)
    const hops = rng.int(2, 8)
    const tag = `tag-${rng.int(1, 4)}`
    return toolCallQuestion({
      tool: 'lane.route',
      params: [
        { name: 'lane', description: '字符串，必须是 "left" 或 "right"（必填）' },
        { name: 'hops', description: '整数，跳数（必填）' },
        { name: 'tag', description: '字符串，路由标签（必填）' },
      ],
      task: `把流量放到 ${lane} 车道，跳数为 ${hops}，标签为 ${tag}。`,
      expected: { lane, hops, tag },
      requiredKeys: ['lane', 'hops', 'tag'],
      allowedValues: { lane: ['left', 'right'] },
    })
  },
  // 6. crate.stack（含布尔参数）
  (rng) => {
    const crate = `crate-${rng.int(1, 9)}`
    const tier = rng.int(1, 4)
    const sealed = rng.int(0, 1) === 1
    return toolCallQuestion({
      tool: 'crate.stack',
      params: [
        { name: 'crate', description: '字符串，箱子名称（必填）' },
        { name: 'tier', description: '整数，层号（必填）' },
        { name: 'sealed', description: '布尔值 true 或 false（必填）' },
      ],
      task: `把 ${crate} 放到第 ${tier} 层，并把 sealed 设为 ${sealed ? 'true' : 'false'}。`,
      expected: { crate, tier, sealed },
      requiredKeys: ['crate', 'tier', 'sealed'],
    })
  },
  // 7. pipe.open
  (rng) => {
    const valve = rng.pick(['open', 'closed'] as const)
    const pressure = rng.int(5, 40)
    const pipe = `pipe-${rng.int(1, 6)}`
    return toolCallQuestion({
      tool: 'pipe.open',
      params: [
        { name: 'pipe', description: '字符串，管道名称（必填）' },
        { name: 'pressure', description: '整数，压力值（必填）' },
        { name: 'valve', description: '字符串，必须是 "open" 或 "closed"（必填）' },
      ],
      task: `把 ${pipe} 的压力设为 ${pressure}，阀门状态设为 ${valve}。`,
      expected: { pipe, pressure, valve },
      requiredKeys: ['pipe', 'pressure', 'valve'],
      allowedValues: { valve: ['open', 'closed'] },
    })
  },
  // 8. map.pin
  (rng) => {
    const pin = `pin-${rng.int(1, 9)}`
    const x = rng.int(-5, 9)
    const y = rng.int(0, 9)
    return toolCallQuestion({
      tool: 'map.pin',
      params: [
        { name: 'pin', description: '字符串，标记名称（必填）' },
        { name: 'x', description: '整数，横坐标（必填）' },
        { name: 'y', description: '整数，纵坐标（必填）' },
      ],
      task: `在坐标 (${x}, ${y}) 处放置标记 ${pin}。`,
      expected: { pin, x, y },
      requiredKeys: ['pin', 'x', 'y'],
    })
  },
]

// ---------------------------------------------------------------------------
// 6) cross-file：虚构小仓库，问符号定义/引用在哪个文件
// ---------------------------------------------------------------------------

const CROSS_FILE_PACKS = ['alpha', 'beta', 'gamma', 'delta', 'omega', 'sigma'] as const
const CROSS_FILE_LEAVES = ['entry', 'util', 'core', 'store', 'flow', 'pivot'] as const
const CROSS_FILE_SYMBOLS = ['wobble', 'soak', 'nudge', 'shard', 'glim', 'flint', 'moss', 'quill', 'sable', 'thimble'] as const
const CROSS_FILE_LOCALS = ['lift', 'trim', 'fold', 'bump', 'toil', 'warp', 'pack', 'cling'] as const

interface CrossFileOptions {
  fileCount: number
  mode: 'defined' | 'referenced'
  /** 每个文件多一个辅助函数，让文件行数上限达到 10 行。 */
  extraCall?: boolean
}

function buildCrossFileQuestion(rng: Rng, options: CrossFileOptions): TemplateDraft {
  const fileCount = options.fileCount
  const packs = rng.shuffle([...CROSS_FILE_PACKS]).slice(0, fileCount)
  const leaves = rng.shuffle([...CROSS_FILE_LEAVES]).slice(0, fileCount)
  const paths = packs.map((pack, i) => `src/${pack}/${leaves[i]!}.ts`)
  const symbol = rng.pick([...CROSS_FILE_SYMBOLS])
  const localNames = rng.shuffle([...CROSS_FILE_LOCALS])
  const targetIndex = rng.int(0, fileCount - 1)
  let referIndex = targetIndex
  if (options.mode === 'referenced') {
    referIndex = (targetIndex + rng.int(1, fileCount - 1)) % fileCount
  }
  const files = paths.map((path, i) => {
    const pack = packs[i]!
    const local = `${localNames[i % localNames.length]!}_${i}`
    const lines = [`// module ${pack}`, `def ${local}(v) {`, `  return v + ${rng.int(1, 9)}`, '}']
    if (i === targetIndex) {
      lines.push('', `def ${symbol}(v) {`, `  return ${local}(v) * ${rng.int(2, 5)}`, '}')
    } else if (options.mode === 'referenced' && i === referIndex) {
      lines.push('', `def hook_${i}(v) {`, `  return ${symbol}(v) + ${rng.int(1, 4)}`, '}')
    } else {
      const second = `${localNames[(i + 1) % localNames.length]!}_${i}`
      lines.push('', `def ${second}(v) {`, `  return ${local}(v) * ${rng.int(2, 5)}`, '}')
    }
    if (options.extraCall === true) {
      lines.push('', `def helper_${i}(v) {`, `  return ${local}(v) - ${rng.int(1, 3)}`, '}')
    }
    return { path, content: lines.join('\n') }
  })
  const answerPath = options.mode === 'defined' ? paths[targetIndex]! : paths[referIndex]!
  const optionPaths = rng.shuffle([...paths])
  const expectedIndex = optionPaths.indexOf(answerPath)
  const labels = ['A', 'B', 'C', 'D', 'E']
  const question = options.mode === 'defined'
    ? `符号 \`${symbol}\` 定义在哪个文件里？`
    : `符号 \`${symbol}\` 在哪个文件里被调用（引用）？`
  const parts: string[] = ['下面是一个虚构的小仓库，所有文件、函数与符号名都是编造的。', '']
  for (const file of files) {
    parts.push(`\`${file.path}\`：`, '```text', file.content, '```', '')
  }
  parts.push(question, '')
  optionPaths.forEach((path, i) => parts.push(`${labels[i]}. \`${path}\``))
  parts.push('', '只输出选项字母，不要解释。')
  return {
    prompt: parts.join('\n'),
    answerKind: 'choice',
    expected: labels[expectedIndex]!,
    scoringRule: CHOICE_SCORING_RULE,
  }
}

const crossFileTemplates: readonly TemplateBuilder[] = [
  (rng) => buildCrossFileQuestion(rng, { fileCount: 3, mode: 'defined' }),
  (rng) => buildCrossFileQuestion(rng, { fileCount: 4, mode: 'defined' }),
  (rng) => buildCrossFileQuestion(rng, { fileCount: 5, mode: 'defined' }),
  (rng) => buildCrossFileQuestion(rng, { fileCount: 3, mode: 'referenced' }),
  (rng) => buildCrossFileQuestion(rng, { fileCount: 4, mode: 'referenced' }),
  (rng) => buildCrossFileQuestion(rng, { fileCount: 5, mode: 'referenced' }),
  (rng) => buildCrossFileQuestion(rng, { fileCount: 4, mode: 'defined', extraCall: true }),
  (rng) => buildCrossFileQuestion(rng, { fileCount: 5, mode: 'referenced', extraCall: true }),
]

// ---------------------------------------------------------------------------
// 题库总表
// ---------------------------------------------------------------------------

const TEMPLATES: Record<QuestionType, readonly TemplateBuilder[]> = {
  'code-output': codeOutputTemplates,
  'bug-localize': bugLocalizeTemplates,
  'state-trace': stateTraceTemplates,
  'dependency-topology': dependencyTemplates,
  'tool-call': toolCallTemplates,
  'cross-file': crossFileTemplates,
}

// 题库自检：每类至少 8 个模板（§2.2）。写错数量会在导入时立刻暴露。
for (const type of QUESTION_TYPES) {
  if (TEMPLATES[type].length < 8) {
    throw new Error(`题库模板不足（${type}）：至少需要 8 个，实际 ${TEMPLATES[type].length} 个`)
  }
}

// ---------------------------------------------------------------------------
// 题目实例化与轮次构建
// ---------------------------------------------------------------------------

/** 单题的种子：由 `(bankVersion, seed, type, index, attempt)` 唯一决定。 */
function questionSeed(
  bankVersion: number,
  seed: number,
  type: QuestionType,
  index: number,
  attempt: number,
): number {
  return deriveSeed([bankVersion, seed, type, index, attempt])
}

function buildQuestion(
  bankVersion: number,
  seed: number,
  type: QuestionType,
  index: number,
  attempt: number,
): ProbeQuestion {
  const rng = makeRng(questionSeed(bankVersion, seed, type, index, attempt))
  const templates = TEMPLATES[type]
  const template = templates[rng.int(0, templates.length - 1)]!
  const draft = template(rng)
  return {
    id: `${bankVersion}:${type}:${index}`,
    type,
    prompt: draft.prompt,
    answerKind: draft.answerKind,
    expected: draft.expected,
    ...(draft.constraints === undefined ? {} : { constraints: draft.constraints }),
    scoringRule: draft.scoringRule,
  }
}

/** 同轮内 `(type, prompt)` 不得重复：撞了就换下一个 attempt（确定性）。 */
function makeUniqueQuestion(
  bankVersion: number,
  seed: number,
  type: QuestionType,
  index: number,
  seen: Set<string>,
): ProbeQuestion {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const question = buildQuestion(bankVersion, seed, type, index, attempt)
    const key = `${type}\u0000${question.prompt}`
    if (seen.has(key)) continue
    seen.add(key)
    return question
  }
  throw new Error(`无法为 ${type}#${index} 生成不重复的题目（seed=${seed}）`)
}

function normalizeSeed(seed: number): number {
  if (!Number.isInteger(seed) || seed < MIN_SEED || seed > MAX_SEED) {
    throw new RangeError(`seed 必须是 [${MIN_SEED}, ${MAX_SEED}] 内的整数`)
  }
  return seed
}

/**
 * 构建一轮探针题（§2.4）。
 *
 * - L1：2 道，来自**不同**类型，`officialQuestions` 为空；
 * - L2：6 个 pair，六类各 1 道；
 * - L3：12 个 pair，六类各 2 道。
 */
export function buildRound(input: { level: 1 | 2 | 3; seed: number; bankVersion?: number }): ProbeRound {
  const level = input.level
  if (level !== 1 && level !== 2 && level !== 3) throw new RangeError('level 必须是 1、2 或 3')
  const seed = normalizeSeed(input.seed)
  const bankVersion = input.bankVersion ?? BANK_VERSION
  if (!Number.isInteger(bankVersion) || bankVersion < 1) {
    throw new RangeError('bankVersion 必须是正整数')
  }

  if (level === 1) {
    const typeRng = makeRng(deriveSeed([bankVersion, seed, 'l1-types']))
    const chosen = typeRng.shuffle([...QUESTION_TYPES]).slice(0, 2)
    const seen = new Set<string>()
    const questions = chosen.map((type) => makeUniqueQuestion(bankVersion, seed, type, 0, seen))
    return {
      bankVersion,
      seed,
      level,
      pairs: questions.map((question, pairIndex) => ({ question, pairIndex })),
      goQuestions: questions,
      officialQuestions: [],
    }
  }

  const repeats = level === 2 ? 1 : 2
  const orderRng = makeRng(deriveSeed([bankVersion, seed, 'question-order']))
  const seen = new Set<string>()
  const questions: ProbeQuestion[] = []
  for (let pass = 0; pass < repeats; pass += 1) {
    const order = orderRng.shuffle([...QUESTION_TYPES])
    for (const type of order) {
      questions.push(makeUniqueQuestion(bankVersion, seed, type, pass, seen))
    }
  }
  // Go 与官方两侧拿到的是同一个题目对象（同 id、同 prompt、同期望答案）。
  const officialQuestions = questions.map((question) => question)
  return {
    bankVersion,
    seed,
    level,
    pairs: questions.map((question, pairIndex) => ({ question, pairIndex })),
    goQuestions: questions,
    officialQuestions,
  }
}

// ---------------------------------------------------------------------------
// 评分：纯函数、确定性、绝不执行任何内容
// ---------------------------------------------------------------------------

export type ScoringReason =
  | 'match'
  | 'mismatch'
  | 'no-answer-found'
  | 'ambiguous-multiple-answers'
  | 'invalid-json'
  | 'missing-required-key'
  | 'invalid-enum-value'
  | 'wrong-type'

export interface ScoringInput {
  question: ProbeQuestion
  /** 模型输出原文（只在内存里用于评分，不落盘）。 */
  rawOutput: string
}

export interface ScoringResult {
  correct: boolean
  /** 判分证据：只含标签级信息，不含答案正文与模型正文。 */
  evidence: {
    answerKind: ProbeQuestion['answerKind']
    /** 提取到的答案标签（choice='B'，integer='42'，toolcall=null）。 */
    extracted: string | null
    /** 期望答案的标签形式（choice='B'，integer='42'，toolcall 用键名列表 join）。 */
    expectedLabel: string
    reason: ScoringReason
    /** toolcall 里出现的无关键名（按字母序）；其它题型省略。 */
    extraKeys?: string[]
  }
}

const CHOICE_PATTERN = /\b([A-F])\b/g
const INTEGER_PATTERN = /(?<![\w.])-?\d+(?![\w.])/g

/** choice：提取独立出现的大写选项字母；多字母歧义即判错。 */
function scoreChoice(question: ProbeQuestion, rawOutput: string): ScoringResult {
  const expectedLabel = String(question.expected).toUpperCase()
  const letters: string[] = []
  for (const match of rawOutput.toUpperCase().matchAll(CHOICE_PATTERN)) {
    const letter = match[1]
    if (letter !== undefined && !letters.includes(letter)) letters.push(letter)
  }
  const base = { answerKind: 'choice' as const, expectedLabel }
  if (letters.length === 0) {
    return { correct: false, evidence: { ...base, extracted: null, reason: 'no-answer-found' } }
  }
  if (letters.length > 1) {
    return { correct: false, evidence: { ...base, extracted: null, reason: 'ambiguous-multiple-answers' } }
  }
  const extracted = letters[0]!
  return {
    correct: extracted === expectedLabel,
    evidence: {
      ...base,
      extracted,
      reason: extracted === expectedLabel ? 'match' : 'mismatch',
    },
  }
}

/** integer：提取第一个独立整数；多个不同整数即歧义。 */
function scoreInteger(question: ProbeQuestion, rawOutput: string): ScoringResult {
  const expectedLabel = String(question.expected)
  const values: number[] = []
  for (const match of rawOutput.matchAll(INTEGER_PATTERN)) {
    const value = Number(match[0])
    if (Number.isFinite(value) && !values.includes(value)) values.push(value)
  }
  const base = { answerKind: 'integer' as const, expectedLabel }
  if (values.length === 0) {
    return { correct: false, evidence: { ...base, extracted: null, reason: 'no-answer-found' } }
  }
  if (values.length > 1) {
    return { correct: false, evidence: { ...base, extracted: null, reason: 'ambiguous-multiple-answers' } }
  }
  const extracted = String(values[0]!)
  const matched = values[0] === Number(question.expected)
  return {
    correct: matched,
    evidence: { ...base, extracted, reason: matched ? 'match' : 'mismatch' },
  }
}

/** 去掉 Markdown 代码围栏，但保留围栏内内容。 */
function stripCodeFences(raw: string): string {
  return raw.replace(/```[a-zA-Z0-9_-]*[ \t]*\n?/g, '\n').replace(/```/g, '')
}

/**
 * 括号配对扫描第一个 `{...}`（不依赖贪婪正则）。
 * 扫描时跟踪字符串与转义，避免把字符串里的花括号当成结构。
 */
function extractFirstJsonObject(raw: string): string | null {
  const text = stripCodeFences(raw)
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    return left.every((item, i) => sameJsonValue(item, right[i]))
  }
  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null) {
    if (Array.isArray(left) !== Array.isArray(right)) return false
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) =>
      Object.prototype.hasOwnProperty.call(right, key) &&
      sameJsonValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  }
  return false
}

/** toolcall：解析 → 必填键 → 类型 → 枚举 → 精确匹配；多余键忽略。 */
function scoreToolCall(question: ProbeQuestion, rawOutput: string): ScoringResult {
  const expected = question.expected as Record<string, unknown>
  const requiredKeys = question.constraints?.requiredKeys ?? Object.keys(expected)
  const expectedLabel = requiredKeys.join(',')
  const base = { answerKind: 'toolcall' as const, expectedLabel }
  const jsonText = extractFirstJsonObject(rawOutput)
  if (jsonText === null) {
    return { correct: false, evidence: { ...base, extracted: null, reason: 'no-answer-found' } }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return { correct: false, evidence: { ...base, extracted: null, reason: 'invalid-json' } }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { correct: false, evidence: { ...base, extracted: null, reason: 'invalid-json' } }
  }
  const record = parsed as Record<string, unknown>
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return { correct: false, evidence: { ...base, extracted: null, reason: 'missing-required-key' } }
    }
  }
  const allowedValues = question.constraints?.allowedValues ?? {}
  for (const key of requiredKeys) {
    const actual = record[key]
    const wanted = expected[key]
    if (jsonTypeOf(actual) !== jsonTypeOf(wanted)) {
      return { correct: false, evidence: { ...base, extracted: null, reason: 'wrong-type' } }
    }
    const allowed = allowedValues[key]
    if (allowed !== undefined && (typeof actual !== 'string' || !allowed.includes(actual))) {
      return { correct: false, evidence: { ...base, extracted: null, reason: 'invalid-enum-value' } }
    }
  }
  const extraKeys = Object.keys(record)
    .filter((key) => !requiredKeys.includes(key))
    .sort()
  const matched = requiredKeys.every((key) => sameJsonValue(record[key], expected[key]))
  const evidence = {
    ...base,
    extracted: null,
    reason: matched ? ('match' as const) : ('mismatch' as const),
  }
  return extraKeys.length === 0
    ? { correct: matched, evidence }
    : { correct: matched, evidence: { ...evidence, extraKeys } }
}

/**
 * 对一条模型输出做静态评分（纯函数：同输入必然同输出，无副作用、无时间依赖）。
 *
 * **绝不执行**模型输出里的任何内容；toolcall 只做 JSON 解析与结构化比较。
 */
export function scoreAnswer(input: ScoringInput): ScoringResult {
  const { question } = input
  const rawOutput = input.rawOutput
  switch (question.answerKind) {
    case 'choice':
      return scoreChoice(question, rawOutput)
    case 'integer':
      return scoreInteger(question, rawOutput)
    case 'toolcall':
      return scoreToolCall(question, rawOutput)
  }
}

// ---------------------------------------------------------------------------
// 配对统计：精确 McNemar
// ---------------------------------------------------------------------------

export interface PairOutcome {
  pairIndex: number
  questionId: string
  /** null = 该侧无效（技术失败/超时/限流/凭据失败/主动取消/预算截断/参数不可比）。 */
  goCorrect: boolean | null
  officialCorrect: boolean | null
  /** 无效原因（两侧任一无效即整对无效）。 */
  invalidReason?: 'go-invalid' | 'official-invalid' | 'both-invalid'
}

export interface PairStats {
  /** 本轮要求的配对数（L2=6, L3=12）。 */
  n: number
  /** 两侧都有效的配对数。 */
  validPairs: number
  /** 官方正确 且 Go 错误。 */
  b: number
  /** Go 正确 且 官方错误。 */
  c: number
  bothCorrect: number
  bothWrong: number
  /** Δ = (b - c) / n。分母固定为 n（规格要求），不是 validPairs。 */
  delta: number
  /** 单侧精确 McNemar p = P(Binomial(b+c, 0.5) >= b)；b+c===0 时 p=1。 */
  p: number
  officialCorrectCount: number
  goCorrectCount: number
}

/** 对数二项系数（大 m 时用，避免直接算阶乘溢出）。 */
function logBinomialCoefficient(n: number, k: number): number {
  const kk = Math.min(k, n - k)
  let log = 0
  for (let i = 1; i <= kk; i += 1) log += Math.log((n - kk + i) / i)
  return log
}

/**
 * 精确二项上尾概率 `P(Binomial(m, 0.5) >= atLeast)`。
 *
 * - `m === 0` → 1（没有不一致的配对时不存在证据）；
 * - `m <= 50`：整数二项系数 + `2^-m`（二进制精确），结果也是精确的；
 * - `m > 50`：对数空间 + 递推，避免溢出与下溢。
 */
export function binomialUpperTail(m: number, atLeast: number): number {
  const total = Math.max(0, Math.trunc(m))
  const from = Math.max(0, Math.min(Math.trunc(atLeast), total))
  if (total === 0) return 1
  if (from === 0) return 1
  if (total <= 50) {
    let sum = 0
    let coefficient = 1
    for (let k = 0; k <= total; k += 1) {
      if (k >= from) sum += coefficient
      coefficient = (coefficient * (total - k)) / (k + 1)
    }
    return Math.min(1, sum / 2 ** total)
  }
  let term = Math.exp(logBinomialCoefficient(total, from) - total * Math.LN2)
  let sum = 0
  for (let k = from; k <= total; k += 1) {
    sum += term
    term *= (total - k) / (k + 1)
  }
  return Math.min(1, Math.max(0, sum))
}

/** 汇总配对结果（§3）。Δ 的分母固定为 `n`。 */
export function computePairStats(outcomes: readonly PairOutcome[], n: number): PairStats {
  const requested = Math.max(0, Math.trunc(n))
  let validPairs = 0
  let b = 0
  let c = 0
  let bothCorrect = 0
  let bothWrong = 0
  let officialCorrectCount = 0
  let goCorrectCount = 0
  for (const outcome of outcomes) {
    if (outcome.officialCorrect === true) officialCorrectCount += 1
    if (outcome.goCorrect === true) goCorrectCount += 1
    if (outcome.goCorrect === null || outcome.officialCorrect === null) continue
    validPairs += 1
    if (outcome.goCorrect && outcome.officialCorrect) bothCorrect += 1
    else if (!outcome.goCorrect && !outcome.officialCorrect) bothWrong += 1
    else if (outcome.officialCorrect) b += 1
    else c += 1
  }
  const delta = requested > 0 ? (b - c) / requested : 0
  const p = binomialUpperTail(b + c, b)
  return { n: requested, validPairs, b, c, bothCorrect, bothWrong, delta, p, officialCorrectCount, goCorrectCount }
}

// ---------------------------------------------------------------------------
// 确认规则与恢复规则（§3.1 / §3.2）
// ---------------------------------------------------------------------------

export interface ConfirmationPolicy {
  minDelta: number
  /** 可配置：默认 0.05（统计正确）。 */
  maxP: number
  officialMinPassRatio: number
  minOfficialPass: number
}

export const DEFAULT_POLICY: Record<2 | 3, ConfirmationPolicy> = {
  2: { minDelta: 0.5, maxP: 0.05, officialMinPassRatio: 5 / 6, minOfficialPass: 5 },
  3: { minDelta: 0.5, maxP: 0.05, officialMinPassRatio: 8 / 12, minOfficialPass: 8 },
}

export type ConfirmationVerdict = 'CONFIRMED' | 'NOT_CONFIRMED' | 'INCONCLUSIVE'

export interface ConfirmationResult {
  verdict: ConfirmationVerdict
  stats: PairStats
  /** 稳定机器可读串。 */
  reasons: string[]
  policy: ConfirmationPolicy
}

/** 三层确认：有效配对数 → 官方合格线 → Δ → p（全部满足才 CONFIRMED）。 */
export function confirmDegraded(input: {
  stats: PairStats
  level: 2 | 3
  policy?: ConfirmationPolicy
}): ConfirmationResult {
  const stats = input.stats
  const policy = input.policy ?? DEFAULT_POLICY[input.level]
  if (stats.validPairs < stats.n) {
    return { verdict: 'INCONCLUSIVE', stats, reasons: ['INVALID_PAIRS'], policy }
  }
  if (stats.officialCorrectCount < policy.minOfficialPass) {
    return { verdict: 'NOT_CONFIRMED', stats, reasons: ['ALL_PAIRS_VALID', 'OFFICIAL_BELOW_FLOOR'], policy }
  }
  if (stats.delta < policy.minDelta) {
    return { verdict: 'NOT_CONFIRMED', stats, reasons: ['ALL_PAIRS_VALID', 'DELTA_TOO_SMALL'], policy }
  }
  if (stats.p > policy.maxP) {
    return { verdict: 'NOT_CONFIRMED', stats, reasons: ['ALL_PAIRS_VALID', 'P_TOO_LARGE'], policy }
  }
  return { verdict: 'CONFIRMED', stats, reasons: ['ALL_PAIRS_VALID', 'ALL_THRESHOLDS_MET'], policy }
}

export const RECOVERY_POLICY = { officialMinPass: 10, maxB: 1 } as const

export interface RecoveryResult {
  met: boolean
  stats: PairStats
  reasons: string[]
}

/** L3 恢复：n=12 全有效，且官方 ≥10/12、b ≤ 1。 */
export function confirmRecovery(input: { stats: PairStats }): RecoveryResult {
  const stats = input.stats
  if (stats.n !== 12 || stats.validPairs !== 12) {
    return { met: false, stats, reasons: ['INVALID_PAIRS'] }
  }
  const officialOk = stats.officialCorrectCount >= RECOVERY_POLICY.officialMinPass
  const bOk = stats.b <= RECOVERY_POLICY.maxB
  const reasons: string[] = []
  reasons.push(officialOk ? 'OFFICIAL_FLOOR_MET' : 'OFFICIAL_BELOW_FLOOR')
  reasons.push(bOk ? 'B_WITHIN_LIMIT' : 'B_EXCEEDS_LIMIT')
  return { met: officialOk && bOk, stats, reasons }
}

// ---------------------------------------------------------------------------
// 轮次编排（不发请求，只编排；transport 由调用方注入）
// ---------------------------------------------------------------------------

export interface ProbeTransport {
  /** 发一次探针请求，返回原始文本；技术失败抛错或返回 `{ ok: false }`。 */
  send(request: {
    question: ProbeQuestion
    route: 'go' | 'official'
    maxInputTokens: number
    maxOutputTokens: number
    system: string
  }): Promise<{ ok: true; rawOutput: string } | { ok: false; invalidReason: string }>
}

export interface RunRoundInput {
  level: 1 | 2 | 3
  round: ProbeRound
  transport: ProbeTransport
  limits: { maxInputTokens: number; maxOutputTokens: number }
  /** 并发上限；L3 要求串行（默认 1），L1/L2 默认 2。 */
  concurrency?: number
}

export interface RunRoundResult {
  level: 1 | 2 | 3
  bankVersion: number
  seed: number
  /** L1 结论：2/2→PASS，0/2→FAIL，1/2→INCONCLUSIVE；任一题技术失败→TECHNICAL_FAILURE。 */
  l1Verdict?: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'TECHNICAL_FAILURE'
  outcomes: PairOutcome[]
  stats?: PairStats
  confirmation?: ConfirmationResult
  recovery?: RecoveryResult
  /** 审计用：每题的评分证据（不含题面/答卷正文）。 */
  scoring: {
    questionId: string
    type: QuestionType
    side: 'go' | 'official'
    correct: boolean
    reason: ScoringReason
    extracted: string | null
    expectedLabel: string
  }[]
  /** 本轮实际发出的请求数（供预算结算）。 */
  requestsSent: { go: number; official: number }
  /** 技术失败计数。 */
  technicalFailures: number
}

/** 受限并发池（自己实现，不依赖外部库；同一时刻最多 `limit` 个 worker）。 */
async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const raw = Number.isFinite(limit) ? Math.floor(limit) : 1
  const size = Math.min(Math.max(1, raw), Math.max(1, items.length))
  let cursor = 0
  const runners: Promise<void>[] = []
  for (let slot = 0; slot < size; slot += 1) {
    runners.push((async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= items.length) return
        await worker(items[index]!, index)
      }
    })())
  }
  await Promise.all(runners)
}

function defaultConcurrency(level: 1 | 2 | 3): number {
  return level === 3 ? 1 : 2
}

function compareScoring(
  left: RunRoundResult['scoring'][number],
  right: RunRoundResult['scoring'][number],
): number {
  if (left.questionId !== right.questionId) return left.questionId < right.questionId ? -1 : 1
  if (left.side !== right.side) return left.side < right.side ? -1 : 1
  return 0
}

/**
 * 执行一轮探针（§4）。
 *
 * - L1 只发 Go 侧（2 次），不发官方；
 * - L2/L3 每个 pair 先 Go 后官方（同一题），两侧独立会话由 transport 实现保证；
 * - 任一 `!ok` → 该侧 null + invalidReason，该 pair 记为无效；
 * - **不重试**（重试策略属于调用方）；
 * - 不落盘、不读写文件、不碰 DSH。
 */
export async function runRound(input: RunRoundInput): Promise<RunRoundResult> {
  const { level, round } = input
  const system = PROBE_SYSTEM_PROMPT
  const requestsSent = { go: 0, official: 0 }
  let technicalFailures = 0
  const scoring: RunRoundResult['scoring'] = []

  const exchange = async (
    question: ProbeQuestion,
    route: 'go' | 'official',
  ): Promise<{ ok: true; rawOutput: string } | { ok: false }> => {
    requestsSent[route] += 1
    try {
      const result = await input.transport.send({
        question,
        route,
        maxInputTokens: input.limits.maxInputTokens,
        maxOutputTokens: input.limits.maxOutputTokens,
        system,
      })
      if (!result.ok) {
        technicalFailures += 1
        return { ok: false }
      }
      return { ok: true, rawOutput: result.rawOutput }
    } catch {
      technicalFailures += 1
      return { ok: false }
    }
  }

  const scoreSide = (
    question: ProbeQuestion,
    rawOutput: string,
    side: 'go' | 'official',
  ): boolean => {
    const scored = scoreAnswer({ question, rawOutput })
    scoring.push({
      questionId: question.id,
      type: question.type,
      side,
      correct: scored.correct,
      reason: scored.evidence.reason,
      extracted: scored.evidence.extracted,
      expectedLabel: scored.evidence.expectedLabel,
    })
    return scored.correct
  }

  if (level === 1) {
    const questions = round.goQuestions
    const outcomes: PairOutcome[] = questions.map((question, pairIndex) => ({
      pairIndex,
      questionId: question.id,
      goCorrect: null,
      officialCorrect: null,
    }))
    await runWithConcurrency(
      questions.map((_, i) => i),
      input.concurrency ?? defaultConcurrency(level),
      async (index) => {
        const question = questions[index]!
        const result = await exchange(question, 'go')
        const outcome = outcomes[index]!
        if (!result.ok) {
          outcome.invalidReason = 'go-invalid'
          return
        }
        outcome.goCorrect = scoreSide(question, result.rawOutput, 'go')
      },
    )
    const passed = outcomes.filter((outcome) => outcome.goCorrect === true).length
    const l1Verdict: RunRoundResult['l1Verdict'] =
      technicalFailures > 0
        ? 'TECHNICAL_FAILURE'
        : passed === questions.length
          ? 'PASS'
          : passed === 0
            ? 'FAIL'
            : 'INCONCLUSIVE'
    scoring.sort(compareScoring)
    return {
      level,
      bankVersion: round.bankVersion,
      seed: round.seed,
      l1Verdict,
      outcomes,
      scoring,
      requestsSent,
      technicalFailures,
    }
  }

  const pairCount = round.pairs.length
  const slots: (PairOutcome | undefined)[] = new Array(pairCount)
  await runWithConcurrency(
    round.pairs,
    input.concurrency ?? defaultConcurrency(level),
    async (pair) => {
      const question = pair.question
      const goResult = await exchange(question, 'go')
      const officialResult = await exchange(question, 'official')
      const goCorrect = goResult.ok ? scoreSide(question, goResult.rawOutput, 'go') : null
      const officialCorrect = officialResult.ok
        ? scoreSide(question, officialResult.rawOutput, 'official')
        : null
      const outcome: PairOutcome = {
        pairIndex: pair.pairIndex,
        questionId: question.id,
        goCorrect,
        officialCorrect,
      }
      if (goCorrect === null || officialCorrect === null) {
        outcome.invalidReason =
          goCorrect === null && officialCorrect === null
            ? 'both-invalid'
            : goCorrect === null
              ? 'go-invalid'
              : 'official-invalid'
      }
      slots[pair.pairIndex] = outcome
    },
  )
  const outcomes = slots.filter((outcome): outcome is PairOutcome => outcome !== undefined)
  const stats = computePairStats(outcomes, pairCount)
  const confirmation = confirmDegraded({ stats, level })
  const recovery = level === 3 ? confirmRecovery({ stats }) : undefined
  scoring.sort(compareScoring)
  return {
    level,
    bankVersion: round.bankVersion,
    seed: round.seed,
    outcomes,
    stats,
    confirmation,
    recovery,
    scoring,
    requestsSent,
    technicalFailures,
  }
}
