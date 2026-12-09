# MQG V1 · Step 5 实现规格：探针题库、确定性评分与配对统计

## 0. 边界（重要）

工作目录 `<repo>`（commit `89d9ffa`）。

**有另外两个 agent 在并行修改** `src/index.ts`、`src/types.ts`、`src/state.ts`。

- ✅ **你只允许**：新建 `src/probe.ts`、新建 `tests/probe.test.ts`、新建 `docs/PROBE-BANK.md`
- ❌ **绝对不要改** `src/index.ts`、`src/types.ts`、`src/state.ts`、`src/observe.ts`、`src/redact.ts`、`README.md`、`package.json`、`tsconfig*.json`
- ❌ 不 `git add/commit`、不装包、**绝不联网发模型请求**、不装 profile

所有类型定义在 `src/probe.ts` 内部并导出。主代理之后整合进 index.ts。

## 1. 任务范围

实现**纯逻辑**三件事，不碰网络、不碰存储、不碰 DSH 运行时：

1. **题库**：6 类合成题，可复现种子，同轮无重复，同对同题。
2. **确定性评分**：本地纯函数，封闭式答案。
3. **配对统计**：精确 McNemar + 阈值判定 + 轮次编排数据结构。

真正发请求的部分由调用方注入（见 §4 的 `ProbeTransport` 接口），你只负责调用它。

## 2. 题库规格

六类（`QuestionType`）：
```ts
export type QuestionType =
  | 'code-output'        // 代码输出预测
  | 'bug-localize'       // Bug 定位
  | 'state-trace'        // 算法状态追踪
  | 'dependency-topology'// 依赖拓扑
  | 'tool-call'          // 结构化虚拟工具调用
  | 'cross-file'         // 虚拟代码库跨文件查找
```

### 2.1 硬性要求

- **只用合成内容**：函数名、变量名、目录名全部是编造的（如 `alpha`, `beta`, `node-a`），**不得**出现真实库名、真实 API、真实包名。
- **可复现**：给定 `(bankVersion, seed, type, index)` 必须产出**完全相同**的题。用一个确定性 PRNG（自己实现 xorshift128 或 mulberry32，**不要**用 `Math.random`）。
- **同轮无重复**：`buildRound({level, seed, bankVersion})` 返回的题目集合内，`(type, prompt)` 组合不得重复。
- **同对同题**：`buildPairRound` 生成的每个 pair 里，Go 侧与官方侧拿到的是**同一个 question 对象**（同一 id、同一 prompt、同一期望答案）。
- **封闭式答案**：每题的正确答案必须是可枚举/可精确比较的形式：
  - 选择题：单个大写字母 `A`–`F`
  - 数值题：一个整数（answer 形如 `'42'`）
  - 工具调用题：一个规范化的 JSON 结构（见 2.3），用**结构化比较**而非字符串比较
- **禁止执行模型生成的任何内容**：题库里的"代码"只是文本，评分器只做**静态期望值比较**，绝不 `eval`/`Function`/子进程。

### 2.2 每类的题面与期望答案

每题对象：
```ts
export interface ProbeQuestion {
  id: string                    // `${bankVersion}:${type}:${index}` —— 稳定、可复现
  type: QuestionType
  prompt: string                // 完整题面（合成内容 + 最小固定上下文）
  answerKind: 'choice' | 'integer' | 'toolcall'
  /** 期望答案。choice='B' / integer=42 / toolcall=结构化对象 */
  expected: string | number | Record<string, unknown>
  /** 给评分器的额外约束（toolcall 用）。 */
  constraints?: { requiredKeys: string[]; allowedValues?: Record<string, string[]> }
  /** 该题的判分说明（**不含**答案正文，只写规则），用于 docs 与 scoring evidence。 */
  scoringRule: string
}
```

六类各自要求（每类至少 8 个模板，用 seed 选择实例）：

1. **code-output**：给一段 8–20 行纯文本"代码"（伪语言，但语法严格自洽），问输出。答案：单个整数或单字符。评分：提取首个匹配的 token。
2. **bug-localize**：给一段带单一缺陷的伪代码 + 4 个候选行号（A/B/C/D 各对应一个行号），问哪一行是缺陷。答案：字母。
3. **state-trace**：给一个 5–8 步的数组/栈/队列变换序列，问第 N 步后的某个值。答案：整数。
4. **dependency-topology**：给 4–6 个虚构模块的依赖边，问拓扑排序的某个位置、或某模块的传递依赖数量。答案：整数或字母（多选）。
5. **tool-call**：给一个虚构工具 schema（`fs.read` 风格，参数自定）+ 一个自然语言任务，要求模型**只输出一个 JSON 对象**作为调用参数。答案：结构化对象 + 约束（必填键、枚举值）。评分：解析 JSON → 校验必填键 → 校验枚举 → 忽略无关键（但记录 `extraKeys`）→ 完全匹配才算对。
6. **cross-file**：给一个虚构的 3–5 文件小仓库（每个文件 5–10 行伪代码，文件名如 `src/alpha/entry.ts`），问"哪个文件定义了符号 X"或"符号 X 在哪个文件被引用"。答案：字母（对应文件）。

**最小固定上下文**：所有题的系统提示一致，形如
```
你是一个严格的代码推理基准。只回答最终答案，不要解释。
选择题只输出一个选项字母；数值题只输出一个整数；工具调用题只输出一个 JSON 对象。
```
题面里不得包含"这是测试""你是被监控模型"之类元信息（避免模型改变行为），但**必须**在题库文档里写清这是基准题。

### 2.3 评分器（纯函数、确定性）

```ts
export interface ScoringInput {
  question: ProbeQuestion
  /** 模型输出原文（**不落盘**，只在内存里用于评分）。 */
  rawOutput: string
}
export interface ScoringResult {
  correct: boolean
  /** 判分证据：只含**标签级**信息，不含答案正文与模型正文。 */
  evidence: {
    answerKind: ProbeQuestion['answerKind']
    extracted: string | null       // 提取到的答案标签（choice='B'，integer='42'，toolcall=null）
    expectedLabel: string          // 期望答案的标签形式（choice='B'，integer='42'，toolcall 用键名列表 join）
    reason: ScoringReason
  }
}
export type ScoringReason =
  | 'match'
  | 'mismatch'
  | 'no-answer-found'
  | 'ambiguous-multiple-answers'
  | 'invalid-json'
  | 'missing-required-key'
  | 'invalid-enum-value'
  | 'wrong-type'
```
要求：
- `choice`：从输出里提取**第一个**独立出现的大写字母 A–F（正则 `\b([A-F])\b`）。若出现 ≥2 个不同的字母 → `ambiguous-multiple-answers` 且判错。
- `integer`：提取第一个带可选负号的整数（正则 `(?<![\w.])-?\d+(?![\w.])`）。若出现多个不同整数 → `ambiguous-multiple-answers`。允许输出里有其它说明文字，但只认第一个数字。
- `toolcall`：去掉 ```json 代码围栏，找第一个能解析成对象的 `{...}`（用括号配对扫描，不用正则贪婪）。失败 → `invalid-json`。缺必填键 → `missing-required-key`。枚举不符 → `invalid-enum-value`。类型不符 → `wrong-type`。全通过对 → `match`。
- **绝不**执行任何内容。
- 评分器必须是**纯函数**：同输入同输出，无副作用、无时间依赖。

### 2.4 题库版本与种子

```ts
export const BANK_VERSION = 1
export const MIN_SEED = 0
export const MAX_SEED = 2 ** 31 - 1
export function buildRound(input: { level: 1 | 2 | 3; seed: number; bankVersion?: number }): ProbeRound
export interface ProbeRound {
  bankVersion: number
  seed: number
  level: 1 | 2 | 3
  pairs: ProbePair[]          // L1 也返回 1 个 pair（但只用 Go 侧）
  /** L1: 2 题（各来自不同类）；L2: 6 pair（六类各 1）；L3: 12 pair（六类各 2） */
  goQuestions: ProbeQuestion[]
  officialQuestions: ProbeQuestion[]
}
export interface ProbePair { question: ProbeQuestion; pairIndex: number }
```
- **L1**：`goQuestions` 恰好 2 道，来自**不同**的 `QuestionType`（用 seed 决定选哪两类），`officialQuestions` 为空数组。`pairs` 长度为 2（每 pair 只有题目，无官方侧）。
- **L2**：6 个 pair，六类各 1 道，`goQuestions.length === 6`、`officialQuestions.length === 6`，且 `goQuestions[i].id === officialQuestions[i].id`。
- **L3**：12 个 pair，六类各 2 道，同上。
- 同 round 内 `id` 不重复。
- 相同 `(level, seed, bankVersion)` 两次调用结果**深相等**。
- 不同 seed 结果**不同**（至少题目实例不同）。

## 3. 配对统计（精确 McNemar）

```ts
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
  n: number                 // 本轮要求的配对数（L2=6, L3=12）
  validPairs: number        // 两侧都有效的配对数
  b: number                 // 官方正确 且 Go 错误
  c: number                 // Go 正确 且 官方错误
  bothCorrect: number
  bothWrong: number
  /** Δ = (b - c) / n。分母固定为 n（规格要求），不是 validPairs。 */
  delta: number
  /** 单侧精确 McNemar p = P(Binomial(b+c, 0.5) >= b)；b+c===0 时 p=1。 */
  p: number
  officialCorrectCount: number
  goCorrectCount: number
}
export function computePairStats(outcomes: readonly PairOutcome[], n: number): PairStats
```

**p 值实现要求**：用**精确**二项尾概率（对数阶乘或递推，避免浮点溢出）：
`p = Σ_{k=b}^{m} C(m,k) * 0.5^m`，其中 `m = b + c`。`m === 0` → `p = 1`。
不要用正态近似。

### 3.1 确认规则（三层，全部满足才确认 DEGRADED）

```ts
export interface ConfirmationPolicy {
  minDelta: number                  // 0.50
  maxP: number                      // 0.05（可配置）
  officialMinPassRatio: number      // L2: 5/6 → 用 minOfficialPass 表达
  minOfficialPass: number           // L2=5, L3=8
}
export const DEFAULT_POLICY: Record<2 | 3, ConfirmationPolicy> = {
  2: { minDelta: 0.5, maxP: 0.05, officialMinPassRatio: 5 / 6, minOfficialPass: 5 },
  3: { minDelta: 0.5, maxP: 0.05, officialMinPassRatio: 8 / 12, minOfficialPass: 8 },
}

export type ConfirmationVerdict = 'CONFIRMED' | 'NOT_CONFIRMED' | 'INCONCLUSIVE'
export interface ConfirmationResult {
  verdict: ConfirmationVerdict
  stats: PairStats
  reasons: string[]              // 稳定机器可读串，如 'ALL_PAIRS_VALID'、'DELTA_TOO_SMALL'、'P_TOO_LARGE'、'OFFICIAL_BELOW_FLOOR'、'INVALID_PAIRS'
  policy: ConfirmationPolicy
}
export function confirmDegraded(input: { stats: PairStats; level: 2 | 3; policy?: ConfirmationPolicy }): ConfirmationResult
```
判定顺序：
1. `stats.validPairs < stats.n` → `INCONCLUSIVE`，理由 `INVALID_PAIRS`（**不得**减少分母或挑选表现最差的子集）。
2. `stats.officialCorrectCount < policy.minOfficialPass` → `NOT_CONFIRMED`，理由 `OFFICIAL_BELOW_FLOOR`（官方对照未达最低合格线，说明本轮对照本身不可信）。
3. `stats.delta < policy.minDelta` → `NOT_CONFIRMED`，理由 `DELTA_TOO_SMALL`。
4. `stats.p > policy.maxP` → `NOT_CONFIRMED`，理由 `P_TOO_LARGE`。
5. 否则 `CONFIRMED`，理由 `ALL_THRESHOLDS_MET`。

### 3.2 L3 恢复规则

```ts
export const RECOVERY_POLICY = { officialMinPass: 10, maxB: 1 }   // 官方 ≥10/12 且 b ≤ 1
export interface RecoveryResult { met: boolean; stats: PairStats; reasons: string[] }
export function confirmRecovery(input: { stats: PairStats }): RecoveryResult
```
- 必须 `stats.n === 12 && stats.validPairs === 12`，否则 `met:false`，理由 `INVALID_PAIRS`。
- `officialCorrectCount >= 10` 且 `b <= 1` → `met:true`。

### 3.3 规格阈值自洽性核对（已修正此前的算术错误）

规格原文："用 5:0（L2）及 8:1（L3）验证门槛，另测 4:0（L2）和 5:1（L2）均不能确认。"

**复核结论：规格原文与 p≤0.05 完全自洽，无需任何放宽。** 精确单侧 McNemar
`p = P(Binomial(m, 0.5) ≥ b)`，其中 `m = b + c`：

| 结果 | b | c | m | p = P(X≥b) | Δ=(b−c)/6 | 判定 |
|---|---|---|---|---|---|---|
| `6:0` | 6 | 0 | 6 | 1/64 = **0.015625** | 1.000 | **确认** ✓ |
| `5:0` | 5 | 0 | 5 | 1/32 = **0.03125** | 0.833 | **确认** ✓（规格要求确认） |
| `4:0` | 4 | 0 | 4 | 1/16 = **0.0625** | 0.667 | 不确认 ✓（规格要求不确认） |
| `5:1` | 5 | 1 | 6 | 7/64 = **0.109375** | 0.667 | 不确认 ✓（规格要求不确认） |

L3（n=12）：`8:1` → m=9，p = (C(9,8)+C(9,9))/512 = 10/512 = **0.01953125** ≤ 0.05，
Δ = (8−1)/12 = 0.583 ≥ 0.50 → **确认** ✓。

> 此前本规格草稿曾错误地把 `5:0` 算成 `P(X≥4)=0.1875`、把 `4:0` 算成 `P(X≥3)=0.3125`
> （多算了一档），据此得出"规格自相矛盾"的错误结论。**该结论已撤销。**
> 正确实现：`DEFAULT_POLICY` 用 `maxP = 0.05`，不做任何放宽。

**你要做的**：
1. 严格实现 §3 公式，`DEFAULT_POLICY.maxP = 0.05`。
2. 测试断言上表每一个真实 p 值（用 `Math.abs(p - 期望) < 1e-12`）。
3. 断言 `6:0` 与 `5:0` 都 CONFIRMED；`4:0` 与 `5:1` 都 NOT_CONFIRMED。
4. 另加阈值敏感性对照：把 `maxP` 收紧到 `0.02` 后 `5:0` 变为 NOT_CONFIRMED、`6:0` 仍 CONFIRMED，
   证明 `maxP` 确实可配置（这是"更严格策略"的可选开关，不是默认值）。
5. `docs/PROBE-BANK.md` 里写这张表，并注明"规格与实现自洽"。

**关于 `OFFICIAL_BELOW_FLOOR` 的构造**：`b=8` 蕴含官方正确数 ≥8，所以"8:1 且 officialCorrect=7"
在数学上不可达。测试应改用**可达的等价形**，例如 official=7、b=7、c=0（m=7，p=1/128=0.0078 达标，
但 official 7 < 8 → `OFFICIAL_BELOW_FLOOR`），以此断言官方最低合格线先于统计阈值生效。

## 4. 轮次编排（不发请求，只编排）

```ts
export interface ProbeTransport {
  /** 发一次探针请求，返回原始文本；技术失败抛错或返回 {invalid: reason}。 */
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
  /** L1 结论：2/2→PASS, 0/2→FAIL, 1/2→INCONCLUSIVE；任一题技术失败→ TECHNICAL_FAILURE */
  l1Verdict?: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'TECHNICAL_FAILURE'
  outcomes: PairOutcome[]
  stats?: PairStats          // L2/L3
  confirmation?: ConfirmationResult
  recovery?: RecoveryResult
  /** 审计用：每题的评分证据（不含题面/答卷正文）。 */
  scoring: { questionId: string; type: QuestionType; side: 'go' | 'official'; correct: boolean; reason: ScoringReason; extracted: string | null; expectedLabel: string }[]
  /** 本轮实际发出的请求数（供预算结算）。 */
  requestsSent: { go: number; official: number }
  /** 技术失败计数。 */
  technicalFailures: number
}
export async function runRound(input: RunRoundInput): Promise<RunRoundResult>
```
要求：
- L1 只发 Go（2 次），不发官方。
- L2/L3 每个 pair 先发 Go 再发官方（同一题），两侧**独立会话**（体现在 transport 实现里，你不负责）。
- 任一 `!ok` → 该侧 `null` + `invalidReason`；该 pair 记为无效。
- L1：任一题技术失败 → `l1Verdict = 'TECHNICAL_FAILURE'`（不动状态）。
- **不重试**：`runRound` 自身绝不重试（重试策略是调用方的事，L3 默认禁用重试）。
- 并发：用受限并发池（自己实现，不要依赖外部库）。L3 默认 1。
- 不落盘、不读写文件、不碰 DSH。

## 5. 测试（`tests/probe.test.ts`）

用 `node:test`，**不联网**（全部用假 `ProbeTransport`）。至少 30 条：

**题库**
1. 同 `(level,seed)` 两次 `buildRound` 深相等
2. 不同 seed 结果不同
3. L1：`goQuestions.length===2`、两题类型不同、`officialQuestions.length===0`
4. L2：6 pair、六类各 1、`goQuestions[i].id===officialQuestions[i].id`、同轮 id 无重复
5. L3：12 pair、六类各 2、无重复
6. 题库内容不含真实包名（断言 prompt 里不含 `react`/`lodash`/`numpy`/`django` 等词）
7. 每题 `scoringRule` 非空、`expected` 类型与 `answerKind` 匹配

**评分**
8. choice 命中 `B`
9. choice 大小写/多余文字仍能提取
10. choice 出现两个不同字母 → `ambiguous-multiple-answers` 判错
11. integer 命中
12. integer 多个不同数字 → ambiguous
13. integer 负数
14. toolcall 纯 JSON → match
15. toolcall 带 ```json 围栏 → match
16. toolcall 缺必填键 → `missing-required-key`
17. toolcall 枚举错 → `invalid-enum-value`
18. toolcall 类型错 → `wrong-type`
19. toolcall 非法 JSON → `invalid-json`
20. 空输出 → `no-answer-found`
21. 评分器是纯函数：同一输入调用 3 次结果相同

**统计**
22. 全对 → b=c=0，p=1
23. `6:0` → p≈0.015625（用 `Math.abs(p-1/64)<1e-12` 断言）
24. `5:0` → p≈0.03125（`P(X≥5)=1/32`；**注意不是 0.1875**，那是 `P(X≥4)`）
25. `5:1` → m=6，p≈0.109375
26. L3 `8:1` → p≈10/512=0.01953125
27. 无效配对：`validPairs < n` → `INCONCLUSIVE` + `INVALID_PAIRS`，且 Δ 分母仍是 n
28. `6:0` → CONFIRMED
29. `5:0` → CONFIRMED（p=0.03125 ≤ 0.05，Δ=0.833 —— 与规格原文一致）
30. `4:0` → NOT_CONFIRMED（`P_TOO_LARGE`：p=0.0625 > 0.05）
31. `5:1` → NOT_CONFIRMED
32. L3 `8:1` → CONFIRMED
33. L3 官方低于最低合格线 → NOT_CONFIRMED（`OFFICIAL_BELOW_FLOOR`）
34. 收紧 `maxP:0.02` → `5:0` 变 NOT_CONFIRMED，`6:0` 仍 CONFIRMED（证明阈值可配置）
35. 恢复：n=12 全有效、official=10、b=1 → `met:true`
36. 恢复：official=10、b=2 → `met:false`
37. 恢复：validPairs=11 → `met:false`

**编排**
38. L1 全对 → `PASS`，`requestsSent.go===2 && official===0`
39. L1 全错 → `FAIL`
40. L1 一对一错 → `INCONCLUSIVE`
41. L1 一题技术失败 → `TECHNICAL_FAILURE`
42. L2 全对两侧 → `stats.n===6`、`confirmation.verdict==='NOT_CONFIRMED'`（Δ=0）
43. `runRound` 不重试：假 transport 记录调用次数，断言等于预期（L2 = 12）
44. L3 并发上限 1：断言 transport 同一时刻最多 1 个未完成调用

## 6. `docs/PROBE-BANK.md`

写清楚：六类题目设计、评分规则、题库版本与种子语义、已知限制、**以及 §3.3 的数学矛盾**（含表格与两种取舍）。

## 7. 验收

```
pnpm run check    # 若因并行任务报错，明确区分是否只来自 index.ts/types.ts/state.ts
pnpm run build
node --test tests/probe.test.ts   # 你的 44 条全绿
```
**注意**：`pnpm run test` 跑的是 `tests/mqg.test.ts`（Step 1 的），你的测试要单独跑并用上面那条命令验；但也要保证 `pnpm run check` 包含你的文件（`tsconfig.test.json` 的 include 是 `tests/**/*.ts`，应该自动包含）。

## 8. 汇报

1. 文件清单 + 行数
2. 你的测试真实输出（44 条）
3. `pnpm run check` 状态与报错归属
4. 与规格取舍/偏差
5. §3.3 数学矛盾的处理方式，以及你建议主代理怎么向用户呈现