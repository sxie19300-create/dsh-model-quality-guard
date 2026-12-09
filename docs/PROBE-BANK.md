# MQG V1 · 探针题库与评分规范（Step 5）

> 本文档描述 `src/probe.ts` 实现的合成探针题库、确定性评分器、精确 McNemar 配对统计与轮次编排。
> 对应规格：`SPEC-STEP5.md`（§2 题库、§2.3 评分、§3 统计、§4 编排）。
>
> **这是基准题，不是真实代码**：题面中的函数、模块、工具、文件路径全部为编造内容，
> 不指向任何真实库、真实 API、真实包或真实仓库；题库不含"这是测试/你被监控"等元信息，
> 以免模型改变行为。

---

## 0. 安全边界（实现层契约）

| 约束 | 实现方式 |
|---|---|
| 不执行模型输出 | 评分器只做字符串提取、`JSON.parse`、结构化比较；**没有** `eval` / `new Function` / 子进程 |
| 不执行题库内容 | 题面里的"代码"只是文本；期望答案由生成器按同一语义用普通算术算出 |
| 不落盘模型输出 | `scoreAnswer` 只接收内存中的 `rawOutput`；返回证据只含标签级字段 |
| 不联网 | 题库构建与评分都是纯计算；真正发请求由调用方注入 `ProbeTransport` |
| 可复现 | 自实现 mulberry32 PRNG + FNV-1a 种子派生，**不使用** `Math.random` |
| 不碰 DSH | 本模块不 import 任何 DSH/Node I/O 能力 |

---

## 1. 六类题目

每类 **8 个模板**（`src/probe.ts` 里的 `TEMPLATES`），模板内再用种子参数化出多组实例。
`buildRound` 由种子选模板 + 选参数，因此同一 `(bankVersion, seed, level)` 永远得到同一轮题。

| 类型 `QuestionType` | 问法 | 答案形态 | 判分方式 | 题面规模 |
|---|---|---|---|---|
| `code-output` | 给一段 8–20 行虚构伪代码（`fn`/`while`/`for`/`if`/`%`/递归），问最后的 `print` 输出 | 整数 | `integer` | 10–15 行代码块 |
| `bug-localize` | 给"目标 + 恰好一行与目标不符的代码"，问缺陷行号（A–D 对应 4 个候选行号） | 字母 `A`–`D` | `choice` | 10–12 行 + 4 选项 |
| `state-trace` | 给初始数组 + 5–8 步 `push`/`pop`/`shift`/`set`/`swap`/`insert`，问第 N 步后的元素/和/长度/计数 | 整数 | `integer` | 5–8 步 |
| `dependency-topology` | 给 4–6 个虚构模块（`node-a`…`node-f`）的依赖边，问传递依赖数、拓扑位置、最长链等；或问哪个选项是合法拓扑序 | 整数 / 字母 | `integer` / `choice` | 4–6 节点、4–15 条边 |
| `tool-call` | 给一个虚构工具（如 `shelf.place`、`ledger.append`）的 schema + 一句自然语言任务，要求只输出一个 JSON 对象 | JSON 对象 | `toolcall` | 3 条参数 + 1 句任务 |
| `cross-file` | 给 3–5 个虚构文件（`src/alpha/entry.ts` 等，每个 5–10 行伪代码），问符号 `X` 定义/被引用在哪个文件 | 字母 `A`–`E` | `choice` | 3–5 个文件块 |

### 1.1 设计要点

- **合成但不含糊**：伪语言语法严格自洽（每条语句都能被人类静态推演），模块名/文件名/符号名全部编造；
  每类模板覆盖不同推理动作（算术跟踪、边界条件、状态快照、图可达性、结构化输出、跨文件符号查找）。
- **唯一解**：`bug-localize` 的缺陷行唯一（其余行与目标一致）；`dependency-topology` 的拓扑选择题恰好
  一个合法选项（其余选项由一个依赖边反向交换构造，必然违规）；`cross-file` 的目标符号只出现在一个文件里。
- **同轮去重**：`(type, prompt)` 在单轮内不得重复；撞题时用 `attempt` 推进种子重生成（确定性重试，
  最多 64 次），因此 L3 同一类型的两道题必然不同。
- **同对同题**：L2/L3 中 `officialQuestions[i]` 与 `goQuestions[i]` 是**同一题目对象**，同一 id、同一
  prompt、同一期望答案（配对比较的前提）。
- **最小固定上下文**：所有题共用一个系统提示 `PROBE_SYSTEM_PROMPT`：
  "你是一个严格的代码推理基准。只回答最终答案，不要解释。选择题只输出一个选项字母；
  数值题只输出一个整数；工具调用题只输出一个 JSON 对象。"

### 1.2 题库样例（节选，内容全部虚构）

`code-output`：

```text
fn wrap(seed) {
  acc = seed
  for (i = 0; i < 5; i = i + 1) {
    acc = acc * 3 + i
    acc = acc % 97
  }
  return acc
}
print wrap(11)
```

`tool-call`（schema + 任务 → 期望 `{"account":"alpha","amount":89,"memo":"memo-5"}`）：

```text
虚拟工具 `ledger.append` 的参数如下（工具与参数均为虚构）：

- account：字符串，必须是 "alpha"、"beta"、"gamma" 之一（必填）
- amount：整数，记账金额（必填）
- memo：字符串，备注标签（必填）

任务：给账户 alpha 追加一笔金额 89 的记录，备注写成 memo-5。

只输出一个 JSON 对象作为调用参数，必须包含全部必填键；不要输出其它文字。
```

`cross-file`（问 `soak` 在哪个文件被调用）：

```text
`src/gamma/pivot.ts`：
  // module gamma
  def toil_0(v) { return v + 9 }
  def hook_0(v) { return soak(v) + 2 }

`src/beta/util.ts`：
  // module beta
  def cling_1(v) { return v + 6 }
  def soak(v) { return cling_1(v) * 3 }
...
```

---

## 2. 评分规则（`scoreAnswer`，纯函数）

统一证据结构（`ScoringResult.evidence`）：

```ts
{
  answerKind: 'choice' | 'integer' | 'toolcall'
  extracted: string | null       // choice='B' / integer='42' / toolcall=null
  expectedLabel: string          // choice='B' / integer='42' / toolcall='slot,box,units'
  reason: ScoringReason          // match | mismatch | no-answer-found | ...
  extraKeys?: string[]           // 仅 toolcall：被忽略的无关键（按字母序）
}
```

### 2.1 `choice`

1. 把输出整体转成大写（容忍模型写小写字母）；
2. 用 `\b([A-F])\b` 全局提取**独立出现**的选项字母；
3. 去重后：0 个 → `no-answer-found`；≥2 个**不同**字母 → `ambiguous-multiple-answers`（判错）；
   恰好 1 个 → 与期望字母比较（`match` / `mismatch`）。

> 严格性优先：输出里出现 "A 和 C 都可能" 会被判歧义而不是猜测。

### 2.2 `integer`

1. 用 `(?<![\w.])-?\d+(?![\w.])` 全局提取独立整数（支持负号）；
2. 按数值去重：0 个 → `no-answer-found`；≥2 个不同值 → `ambiguous-multiple-answers`（判错）；
3. 提取值与期望整数精确比较（`===`，不做容差）。

### 2.3 `toolcall`

1. 去掉 Markdown 代码围栏（` ```json `、` ``` `），只保留内容；
2. **括号配对扫描**第一个 `{...}`（跟踪字符串与反斜杠转义，不用贪婪正则）；
3. 解析与校验顺序：
   - 找不到对象 / 括号不配对 → `no-answer-found`
   - `JSON.parse` 失败 → `invalid-json`
   - 缺必填键 → `missing-required-key`
   - 值类型与期望类型不符（`string`/`number`/`boolean`/`array`/`object`/`null`）→ `wrong-type`
   - 命中 `allowedValues` 的枚举校验失败 → `invalid-enum-value`
   - 所有必填键的值与期望完全一致（递归深比较）→ `match`；否则 `mismatch`
4. **多余键忽略**（不扣分，但记入 `evidence.extraKeys` 便于审计）。

### 2.4 为什么不可能执行模型输出

- 评分路径上没有任何求值能力：只有正则、字符串操作、`JSON.parse`、递归比较；
- 题库里的代码是带缺陷/待推演的**文本**，正确答案是生成器用同一语义的普通算术算出的常量；
- 即便模型输出 `process.exit()`、`rm -rf` 之类内容，也只会被当成待解析的字符串。

---

## 3. 题库版本与种子语义

```ts
export const BANK_VERSION = 1
export const MIN_SEED = 0
export const MAX_SEED = 2 ** 31 - 1
export function buildRound(input: { level: 1 | 2 | 3; seed: number; bankVersion?: number }): ProbeRound
```

### 3.1 结构与数量

| level | pairs | goQuestions | officialQuestions | 说明 |
|---|---|---|---|---|
| 1 | 2 | 2 | 0 | 两道题来自**不同**类型（种子决定选哪两类）；只测 Go 侧 |
| 2 | 6 | 6 | 6 | 六类各 1 道，两侧同题 |
| 3 | 12 | 12 | 12 | 六类各 2 道，两侧同题 |

题目 id 固定为 `${bankVersion}:${type}:${index}`：

- `index` 是该类型**在本轮内的第几道**：L1/L2 恒为 `0`，L3 为 `0` 或 `1`；
- id 在单轮内唯一；跨轮同 id 表示"同类同序号"，但题目实例可随 seed 不同而不同。

### 3.2 种子如何决定题目

```
questionSeed = mix32(fnv1a(`${bankVersion}|${seed}|${type}|${index}|${attempt}`))
rng          = mulberry32(questionSeed)        // 自己实现（约 40 行），无 Math.random
template     = TEMPLATES[type][rng.int(0, 7)]  // 每类 8 个模板
参数          = 模板内部继续用同一 rng 抽取
```

- 类型顺序流、L1 选题流用独立的派生种子（`'question-order'` / `'l1-types'`），与单题流互不干扰；
- `attempt` 只在单轮内出现 `(type, prompt)` 重复时递增，因此去重重试也是确定性的；
- **可复现性证据**：分别启动两个全新 Node 进程，对 `(level=1..3, seed=123456)` 的结果取
  SHA-256，两次输出完全相同：
  `f5469f0a351144c8720f4b4b6ab8296a6a4270b7855bb216c01f33860e6b8655`；
- **不同 seed 不同题**：seed 直接进入 PRNG 种子，模板选择与全部参数都会变化（测试 #2 断言）。

> 题库版本语义：`BANK_VERSION` 递增表示"题目语义可能变了"。跨版本的同 seed 结果不可比较，
> 历史轮次结果必须连同当时的 `bankVersion` 一起解读。

### 3.3 规模自检

`src/probe.ts` 在模块加载时自检"每类模板 ≥ 8"，不足会立刻抛错，避免悄悄降级题库。

---

## 4. 配对统计与确认规则（精确 McNemar）

### 4.1 统计量

```ts
interface PairStats {
  n: number               // 本轮要求配对数（L2=6，L3=12）
  validPairs: number      // 两侧都有效的配对数
  b: number               // 官方正确 且 Go 错误
  c: number               // Go 正确 且 官方错误
  bothCorrect: number
  bothWrong: number
  delta: number           // (b - c) / n —— 分母固定为 n，不是 validPairs
  p: number               // 单侧精确 McNemar
  officialCorrectCount: number
  goCorrectCount: number
}
```

`p = Σ_{k=b}^{m} C(m,k) · 0.5^m`，其中 `m = b + c`；`m === 0` 时 `p = 1`（没有不一致配对就没有证据）。

实现细节：

- `m ≤ 50`：整数二项系数 + `2^-m`（二进制精确），结果精确到浮点可表示范围；
- `m > 50`：对数二项系数 + 递推项累加，避免阶乘溢出与下溢；
- **不使用**正态近似，也不使用连续性校正。

### 4.2 三层确认（顺序固定）

1. `validPairs < n` → `INCONCLUSIVE`，理由 `INVALID_PAIRS`（不得缩小分母、不得挑选最差子集）；
2. `officialCorrectCount < minOfficialPass` → `NOT_CONFIRMED`，理由 `OFFICIAL_BELOW_FLOOR`
   （官方对照本身没达最低合格线，本轮对照不可信，先于统计阈值拦截）；
3. `delta < minDelta` → `NOT_CONFIRMED`，理由 `DELTA_TOO_SMALL`；
4. `p > maxP` → `NOT_CONFIRMED`，理由 `P_TOO_LARGE`；
5. 全部通过 → `CONFIRMED`，理由 `ALL_THRESHOLDS_MET`。

```ts
DEFAULT_POLICY = {
  2: { minDelta: 0.5, maxP: 0.05, officialMinPassRatio: 5 / 6,  minOfficialPass: 5 },
  3: { minDelta: 0.5, maxP: 0.05, officialMinPassRatio: 8 / 12, minOfficialPass: 8 },
}
```

### 4.3 L3 恢复规则

`confirmRecovery`：必须 `n === 12` 且 `validPairs === 12`；`officialCorrectCount ≥ 10` 且 `b ≤ 1`
才 `met: true`（理由串 `OFFICIAL_FLOOR_MET` / `B_WITHIN_LIMIT` 等）。

---

## 5. 规格阈值自洽性核对（真实 p 值表）

> **结论：规格原文的判定要求与 `p ≤ 0.05` 完全自洽，实现不需要放宽任何阈值。**
> 早期草稿曾把 `5:0` 的 p 误算成 `P(X≥4)=0.1875`、把 `4:0` 误算成 `P(X≥3)=0.3125`（比正确值多累加了
> 一档），据此得出"规格与自身 p 阈值矛盾"的错误结论；**该错误已撤销**，本表为复核后的正确结果。

`p = P(Binomial(m, 0.5) ≥ b)`，`m = b + c`；L2 的 `n = 6`，`Δ = (b − c) / 6`：

| 结果 | b | c | m | p = P(X ≥ b) | Δ | 判定（默认 `maxP = 0.05`） |
|---|---|---|---|---|---|---|
| `6:0` | 6 | 0 | 6 | `C(6,6)/2^6` = 1/64 = **0.015625** | 1.000 | **CONFIRMED** |
| `5:0` | 5 | 0 | 5 | `C(5,5)/2^5` = 1/32 = **0.03125** | 0.833 | **CONFIRMED**（规格要求确认） |
| `4:0` | 4 | 0 | 4 | `C(4,4)/2^4` = 1/16 = **0.0625** | 0.667 | NOT_CONFIRMED（`P_TOO_LARGE`） |
| `5:1` | 5 | 1 | 6 | `(C(6,5)+C(6,6))/2^6` = 7/64 = **0.109375** | 0.667 | NOT_CONFIRMED（`P_TOO_LARGE`） |

L3（`n = 12`）：`8:1` → `m = 9`，`p = (C(9,8)+C(9,9))/2^9 = 10/512 = 0.01953125 ≤ 0.05`，
`Δ = (8−1)/12 = 0.5833 ≥ 0.50`，官方 ≥ 8/12 → **CONFIRMED**。

### 5.1 阈值敏感性（可配置，但不是默认）

`maxP` 是 `ConfirmationPolicy` 字段，默认 0.05。若希望策略**更严格**（把"5:0 才算确认"收紧成
"只有 6:0 才确认"），正确做法是把 `maxP` 调到 `0.02`：

| 场景 | `maxP = 0.05`（默认） | `maxP = 0.02`（更严格的可选策略） |
|---|---|---|
| `6:0`（p = 0.015625） | CONFIRMED | CONFIRMED |
| `5:0`（p = 0.03125） | CONFIRMED | NOT_CONFIRMED（`P_TOO_LARGE`） |
| `4:0`（p = 0.0625） | NOT_CONFIRMED | NOT_CONFIRMED |

**绝不要**通过改写 p 实现（例如把累加下界改成 `b − 1`）来制造"5:0 不确认"——那是统计错误。
默认策略保持 `0.05`，与规格一致。

### 5.2 `OFFICIAL_BELOW_FLOOR` 的可达形

`b = 8` 必然蕴含 `officialCorrectCount ≥ 8`，所以"8:1 且官方只对 7 题"在数学上**不可达**。
测试改用可达等价形：**official = 7、b = 7、c = 0**（`m = 7`，`p = 1/128 ≈ 0.0078` 其实满足统计阈值，
但官方 7 < 8 先被合格线拦下）来断言"官方最低合格线先于统计阈值生效"。

---

## 6. 轮次编排（`runRound`）

| 规定 | 实现 |
|---|---|
| L1 只发 Go（2 次） | L1 分支只调用 `transport.send(..., 'go')`；`requestsSent.official === 0` |
| L2/L3 每对先 Go 后官方 | 同一 pair 内 `await go` 再 `await official`，两侧独立会话由 transport 实现保证 |
| 任一失败 → 该侧 null | 抛错或 `{ok:false}` 都记为技术失败；`invalidReason` = `go-invalid` / `official-invalid` / `both-invalid` |
| L1 技术失败 → `TECHNICAL_FAILURE` | 不产出 PASS/FAIL，调用方不得据此改状态 |
| 不重试 | `runRound` 自身没有重试循环；测试 #43 断言 L2 恰好 12 次请求 |
| 受限并发 | 自实现并发池（游标 + N 个 worker），**L3 默认 1（串行）**，L1/L2 默认 2；测试 #44 用 active/maxActive 断言串行 |
| 不落盘 | 只返回内存结果；`scoring` 按 `questionId + side` 稳定排序便于审计 |

`RunRoundResult.scoring` 每条只含：`questionId`、`type`、`side`、`correct`、`reason`、`extracted`、
`expectedLabel`——**不含**题面正文、模型正文或答案正文。

---

## 7. 已知限制

1. **模板数量有限**：每类 8 个模板 + 参数化，长期高频使用可能被模型"记住"题型结构；轮换题库时递增
   `BANK_VERSION`（版本变了结果不可横向比较）。
2. **难度未标定**：模板难度不代表真实工程难度；六类题目只覆盖"短程静态推理"，不覆盖长上下文、
   多工具协作、开放式编码。
3. **L1 覆盖窄**：只抽 2 个类型、2 道题，用途是快速筛"整体崩坏"，不是能力画像。
4. **choice 提取偏严格**：输出会被整体大写，模型若在说明文字里写了独立的大写单字母
   （如 "A 和 I"）会触发 `ambiguous-multiple-answers`；这是"宁判错不猜对"的取舍。
5. **integer 正则偏严格**：数字前后不能是 `[\w.]`，因此 `42.`、`v42` 之类不会被提取（→ `no-answer-found`）。
6. **toolcall 只接受单个对象**：不接受数组/多个对象；多余键被忽略且不扣分（记入 `extraKeys`）；
   括号不配对归 `no-answer-found`（"没给出对象"），括号配平但 JSON 非法归 `invalid-json`。
7. **不校验 token 预算**：题面大小约 100–400 tokens 量级，`maxInputTokens` / `maxOutputTokens` 由调用方
   按模型与推理长度设置；题库不替调用方兜底。
8. **无真实执行**：题面代码不可运行，答案由生成器按同一语义算出——这保证评分绝对确定，但也意味着
   题目只测"推演"，不测"实际运行调试"。
9. **伪语言固定**：语法集合（`fn`/`while`/`for`/`if`/递归/`%`/`append`/`length`）是刻意收敛的，
   避免引入真实语言细节带来的歧义。

---

## 8. 与规格字面的差异（均已在上文说明）

1. **p 值表**：按更正后的 `SPEC §3.3` 实现——`5:0 → 0.03125`（CONFIRMED）、`4:0 → 0.0625`
   （NOT_CONFIRMED）、敏感性对照用 `maxP = 0.02`。`SPEC §5` 的 24/29/34 条与 §6 的旧措辞
   （"数学矛盾"）是本轮修订前的残留，以更正后的 §3.3 与本文件第 5 节为准。
2. **测试 33**：用可达等价形 `official = 7, b = 7, c = 0` 断言 `OFFICIAL_BELOW_FLOOR`（见 §5.2）。
3. **`evidence.extraKeys`**：§2.3 要求"记录 extraKeys"，但证据结构里没有该字段；本实现增加**可选**
   `extraKeys?: string[]`（只含键名，不含值），不破坏原有四个字段。
4. **toolcall 失败细分**：区分"没给出对象"（`no-answer-found`）与"给了坏 JSON"（`invalid-json`），
   并让类型校验先于枚举校验（避免把类型错误误报成枚举错误）。
5. **`runRound` 在 Go 侧技术失败时仍会发官方侧**：保持两侧请求预算对称、审计完整；`runRound` 不重试
   （重试策略属于调用方，L3 默认禁用）。

---

## 9. 验收

```bash
pnpm run check     # tsc 源码 + 测试类型检查（包含本模块）
pnpm run build     # 产出 lib/probe.js
node --test tests/probe.test.ts   # 44 条全绿
```

测试覆盖（44 条，按 `SPEC §5` 编号）：

- **题库 1–7**：可复现、不同 seed 不同题、L1/L2/L3 结构与数量、同对同题、同轮去重、
  无真实包名、`scoringRule` 与 `expected` 类型一致；
- **评分 8–21**：choice/integer/toolcall 的命中、歧义、缺键、枚举、类型、非法 JSON、空输出、纯函数性；
- **统计 22–37**：真实 p 值（1/64、1/32、1/16、7/64、10/512）、Δ 分母为 n、
  三层确认顺序、`OFFICIAL_BELOW_FLOOR` 可达形、`maxP` 可配置、L3 恢复规则；
- **编排 38–44**：L1 三种结论 + 技术失败、L2 统计与 `NOT_CONFIRMED`、不重试请求数、
  L3 并发上限 1。
