> **本文是中文深度设计/实测文档（DESIGN-ZH）**，记录 MQG 前两步的逐项实现细节与实测数据；面向 GitHub 读者的项目总览见 [README](../README.md)。
>
> **阅读须知（重要）**：正文 §1–§10 是 **Step 1+2 交付时的快照**，所以里面会出现
> "Step 3/4/5/6 未实现"、"`/mqg check` 返回 error"、"authorization: none" 这类**当时成立、
> 现在已经不成立**的表述。后续步骤均已完成：`src/statemachine.ts`、`src/ledger.ts`
> （Step 3）、`src/gate.ts`（Step 4）、`src/probe.ts`（Step 5）、`src/transport.ts` +
> `src/scheduler.ts` + `src/pricing.ts`（Step 6）、`src/channel-audit.ts`（Step 7）。
>
> **当前能力一律以 [README 的 Status 表](../README.md#status--roadmap) 与
> [ACCEPTANCE.md](../ACCEPTANCE.md) 为准**，不要把本文的历史快照当成现状。
> 文中出现的示例取值（provider/model 名、路径）是示意，不代表你的部署配置。

# dsh-model-quality-guard（MQG V1 · Step 1 + 2）

DSH（DeepSeek Harness）原生 Cordis 插件：**被动观察模型用量、把每次 attempt 的 token 账目
与每次工具调用的轨迹脱敏后写成 JSONL**，并提供 `/mqg status` 与只读工具 `mqg_status`。

本仓库当前实现 **Step 1：L0 入口与脱敏 telemetry** + **Step 2：Coding 工具轨迹与循环检测**。

- ✅ 监听 `session/event`，被动采集每次模型 attempt 的最终用量与结构化错误类
- ✅ **零额外网络请求**：不调用模型、不发请求、不做探针
- ✅ 白名单投影 + HMAC 脱敏：Prompt 正文 / reasoning 原文 / 工具参数正文 / 自由文本错误**永不落盘**
- ✅ 工具轨迹：每次 `tool/call → tool/result` 一条脱敏记录（family / mutating / args digest /
  target digest / 耗时），未配对的调用在 `turn/end` 补 `CALL_ABANDONED`
- ✅ 循环检测：四条规则 + 三类排除项 + 两条能力缺口全部落地（见 §10）
- ✅ JSONL 追加写入器：同进程串行 + 跨进程文件锁 + 尾部半行修复
- ✅ `/mqg status` 命令、`mqg_status` 只读工具
- ❌ 状态机/预算/重放/清理（Step 3）、门禁（Step 4）、探针题库（Step 5）、
  真实 Provider（Step 6）——**未实现**，本阶段也不创建 `src/gate.ts`

---

## 1. 安装

```bash
pnpm install          # 首次
pnpm run build        # 产物在 lib/，package.json 的 main 指向 ./lib/index.js
```

配置加载有两种方式（任选其一，都需要先 build）：

1. **profile 里加加载行**：把 `cordis.patch.yml` 的内容合并进 DSH profile 的
   `cordis.patch.yml`。
2. 用插件管理器把本包安装/链接进 profile（`package.json` 已带
   `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`）。

> 未 build 时 `lib/` 不存在，宿主会加载失败；`dsh` 会报模块找不到。

本插件只注入 `commands` 与 `tools` 两个服务（`export const inject = ['commands', 'tools']`），
其余一律用 `ctx.get()` 可选探测，不硬依赖宿主能力。

---

## 2. 配置项

`Config` 手动解析（**不依赖 schemastery**），非法值回落默认、数字做范围钳制：

| 键 | 默认 | 范围 | Step 1 是否消费 |
| --- | --- | --- | --- |
| `enabled` | `true` | 布尔 | ✅ 关掉后不创建 store、不监听事件（命令/工具仍注册，status 显示 `enabled: false`） |
| `storeDir` | `''` | 字符串 | ✅ 空 = `$DSH_HOME/model-quality-guard`；`$DSH_HOME` 缺省 `~/.dsh` |
| `activeAuditEnabled` | `false` | 布尔 | ✅ 只展示（主动检测属于 Step 5） |
| `maxRoutineRequestsPerDay` | `12` | 0–1000 | ⏳ 原样保存给 Step 3 |
| `maxProbeInputTokens` | `1500` | 64–200000 | ⏳ |
| `maxProbeOutputTokens` | `512` | 16–64000 | ⏳ |
| `maxOfficialCostPerDayUSD` | `0.05` | 0–1000 | ⏳ |
| `maxOfficialCostPerMonthUSD` | `1.00` | 0–10000 | ⏳ |
| `maxGoAuditAllowancePercent` | `1` | 0–100 | ⏳ |
| `minRemainingGoAllowancePercent` | `20` | 0–100 | ⏳ |
| `allowExtraUsage` | `false` | 布尔 | ⏳ |
| `allowPaidFallback` | `false` | 布尔 | ⏳ |

**不写** `~/.dsh/storages`（那是 storage 后端目录，有 unit 冲突风险）。

---

## 3. `/mqg` 用法

```
/mqg                     # 等同 /mqg status
/mqg status              # 完整状态
/mqg check [1|2|3]       # Step 1 未实现 → 返回 error
/mqg unlock <id>         # Step 1 未实现 → 返回 error
```

`status` 输出示例（真实输出节选）：

```
MQG · Model Quality Guard v0.1.0（Step 1：L0 采集，零额外网络请求）
enabled: true
storeReady: true
activeAuditEnabled: false
operator: unverified
  · operator: unverified —— 本机无法证明命令来自有权操作该会话的用户（DSH 命令不携带可校验的发起者身份）
authorization: none
  · authorization: none —— Step 1 未实现任何授权机制，check / unlock 等高危动作全部不可用
storeDir: C:\Users\<user>\.dsh\model-quality-guard
files: telemetry.jsonl=12 audit.jsonl=1 state.jsonl=2
repairs: 0
corrupt: none
queue: pending=0 pushed=13 dropped=0 preOpenDropped=0 writeFailures=0
sessions: 1（已淘汰 0）
routes: 1
  · 3ae8aea01ae9 provider=<provider> model=<model> protocol=anthropic-messages attempts=12 lastVerdict=consistent lastSeen=...
capabilities:
  rawUsage: unavailable
  reasoningField: never-populated-by-adapters
  providerRequestId: failure-path-only
  goChannel: not-configured
```

字段含义：

- `storeReady`：三个 JSONL 是否能打开并完成尾部修复。失败不影响插件装载，`storeError` 报错误类
  （如 `EACCES`，**不打印错误原文**）。
- `operator: unverified`：**本机无法证明命令来自有权操作该会话的用户**。DSH 命令不携带可校验的
  发起者身份，因此这里永远不假装"已认证"。
- `authorization: none`：Step 1 没有任何授权机制。
- `files`：三个文件当前的记录条数（open 时扫描到的 + 本次进程追加的）。
- `repairs`：历史尾部半行修复次数。`corrupt`：中间损坏位置（`文件:行号`），`none` 表示无。
- `queue`：`pending` 当前排队，`pushed` 累计入队，`dropped` 因 256 上限丢弃，`preOpenDropped`
  在 store 打开前溢出丢掉的原始事件，`writeFailures` 落盘失败次数。
- `capabilities`：本机能力事实（见 §6 限制清单）。

`mqg_status` 工具：只读，返回同样内容的 JSON 字符串，**不触发调度、联网、授权、预算变动或状态变更**。

---

## 4. 数据文件与记录

只写三个文件（都在 `storeDir`，目录 `0o700`、文件 `0o600`）：

| 文件 | 内容 | Step 1 写入 |
| --- | --- | --- |
| `telemetry.jsonl` | L0 白名单数据 | 每次真实 attempt 一条 `usage` 记录 |
| `audit.jsonl` | 探针/预算/脱敏建议/归属 | `error-attribution`、`abort-attribution` |
| `state.jsonl` | 状态转换与门禁审计 | 首条 `meta`（hashKey）+ `store` 版本 |

`telemetry.jsonl` 一条记录（字段只为示例，值已脱敏）：

```json
{"kind":"usage","v":1,"t":1733745600000,"routeKey":"3ae8aea01ae9c0d1","session":"…","agent":"…",
 "turn":1,"step":1,"attempt":1,"seq":3,"eventType":"assistant/message",
 "provider":"<provider>","model":"<model>","endpointKnown":false,"modelVersionKnown":true,
 "protocol":"anthropic-messages","finishReason":"stop","usageSource":"message",
 "normalized":{"inputTokens":1024,"outputTokens":256,"cacheReadTokens":512,"cacheWriteTokens":0,"totalTokens":1792},
 "latencyMs":1830,"retryIndex":0,"verdict":"consistent","checks":["RAW_USAGE_UNAVAILABLE","REASONING_ABSENT"],
 "countsAsCapabilitySample":true}
```

- `routeKey` = `HMAC-SHA256(hashKey, 'route\0' + [provider, endpointId, modelVersion, reasoningEffort, protocol].join('\0'))`
  前 **16** hex。
- `endpointId`：本机**没有**端点字段，用 provider 名代替，所以 `endpointKnown` 恒 `false`。
- `modelVersionKnown=false` 表示 header 没给 `model`，此时记录里**没有** `model` 键，routeKey 用
  `'unknown'` 占位。**不假设别名等于同一版本**。
- `provider` / `model` 是字面量（非密钥）才写入。
- `errorClass` / `errorStatus` / `requestId`（`pseudonym('request', …)`）只在结构化失败下出现；
  **自由文本 `message` 永不读取**。

### 一致性判定（`checks` 稳定按字典序排序）

| check | 条件 |
| --- | --- |
| `RAW_USAGE_UNAVAILABLE` | 恒出现（适配器丢弃原始 usage 字段，属本机事实） |
| `NEGATIVE_VALUE` | 任一桶 < 0 |
| `REASONING_GT_OUTPUT` | `reasoningTokens > outputTokens` |
| `REASONING_ABSENT` | `reasoningTokens` **键不存在**（不是 0） |
| `TOTAL_DISAGREES` | `totalTokens` 存在、四个桶都存在、且 ≠ input+output+cacheRead+cacheWrite |
| `TOTAL_UNVERIFIED` | `totalTokens` 缺失，或四个桶有一个以上缺失 |
| `ZERO_OUTPUT` | `outputTokens === 0` |
| `FAILED_ATTEMPT` | 有 `errorClass` |
| `INTERRUPTED` | `interrupted === true`（用户取消但有可见前缀） |

`verdict`：

- `disagrees` ← `NEGATIVE_VALUE` / `TOTAL_DISAGREES` / `REASONING_GT_OUTPUT`
- `unverifiable` ← `TOTAL_UNVERIFIED`
- `no-usage` ← `usageSource === 'none'`
- 其余 `consistent`

`countsAsCapabilitySample = true` 仅当：有 usage、无 `errorClass`、未被取消、`outputTokens > 0`。

### 幂等、去重、有界

- **幂等键是 `event.seq`**（会话内唯一）：同一 seq 重复投递 → **零记录**。这是"同一真实 attempt
  的重复事件不重复记账"的唯一实现方式。
- **同一 attempt 的多个 usage 快照不求和**：组装器是 last-wins，所以取 `stream` 里**最后一个**
  `usage` chunk；`data.usage` 存在时以它为准。
- 有界：会话状态 ≤ 512（最久未活动淘汰）、每会话 `seenSeq` ≤ 4096、route 统计 ≤ 256、
  待落盘队列 ≤ 256（溢出丢最旧并计 `dropped`）。

---

## 5. 写入路径与可靠性

- `session/event` 监听器**同步纯计算**，**绝不 await 磁盘**：统计只 push 进有界队列。
- drain 循环由 microtask 触发，每批 32 条，批间 `setTimeout(0)` 让出事件循环。
- 每条记录：`withFileLock(file, …, { waitMs: 5000 })`（`<file>.lock`，跨进程）+ `appendFile` 追加；
  同进程再套一条 Promise 链串行化。**不用** `writeFileAtomic`（整文件替换会丢并发追加）。
- 单条记录 > 8 KiB 直接拒绝抛错（防意外巨型记录）。
- 尾部半行修复在 `open()` 的锁内做：先补一个 `\n` 让残片单独成行，再追加一条
  `{kind:'tail-repair', v:1, t, bytes, sha256, previewLength}` 记录。残片随后会在 `readAll()`
  里作为"中间损坏"报 `corruptAt`（行号），`status` 的 `corrupt` 段也会显示。
- 中间损坏（非最后一行的 `JSON.parse` 失败）不阻塞读取，只报行号，供 Step 3 把受影响状态标为不可用。

---

## 6. Step 1 实测结果与限制清单

实测环境：Windows + Node v24.20.0 + TypeScript 5.9.3，DSH `0.2.2-rc.5` Desktop 打包版。

```
pnpm run check   → src 与 tests 两个 tsconfig 均零错误
pnpm run build   → lib/{index,observe,redact,state,types}.js
pnpm run test    → tests 18 / pass 18 / fail 0
node -e "import('./lib/index.js').then(m=>console.log(typeof m.apply, m.name))"
                 → function dsh-model-quality-guard
```

另跑过一次假 `ctx` 的集成自检（`apply` → 真实落盘 → `/mqg status`）：telemetry/audit/state 三个文件
写入正常；`operator: unverified`、`authorization: none`、`capabilities` 段都在；`SECRET_PROMPT`
与 hashKey 都不在 telemetry/audit 里；`data.usage` 优先于 stream；`latencyMs` 来自事件时间差。

### 限制（本机事实，不是实现缺陷）

1. **raw usage 不可得**：两个适配器都把原始 usage 字段丢了，无法回溯 provider 原始响应 → 每条
   route 记 `RAW_USAGE_UNAVAILABLE` 能力标记；`capabilities.rawUsage: 'unavailable'`。
2. **`reasoningTokens` 恒缺**：本机适配器**不赋值**。缺字段与"值为 0"在记录里严格区分
   （`REASONING_ABSENT` vs `reasoningTokens: 0`）。
3. **成功请求没有 provider `requestId`**：只有失败路径（`LlmFailure.requestId`）才有，因此
   `providerRequestId: 'failure-path-only'`。成功记录里**没有**可对账的 provider 侧 ID。
4. **Go 通道未配置**：`goChannel: 'not-configured'`，Step 1 不采集也不判断。
5. **操作者身份不可验证**：`operator: unverified`。命令调用不携带可校验的用户身份，任何
   "这是用户本人授权"的声明都不可靠，Step 4 的门禁授权必须建立在这条事实上。
6. **无 schemastery Config schema**：配置是手写解析（规格要求）。宿主侧看不到字段说明，
   非法值只能静默回落默认，没有 schema 级校验/提示。
7. `inputTokens` 已扣 cache：`inputTokens` 是 DeepSeek `prompt_tokens` 减掉 cache 命中后的值，
   所以总账关系是 `input + output + cacheRead + cacheWrite`（不是 `input + output`）。
8. `endpointKnown` 恒 `false`（本机没有端点字段），`endpointId` 只是 provider 名的别名。
9. 记录条数在 status 里是"open 时扫描 + 本进程追加"的近似值；跨进程并发写入时，另一个进程的
   新增要等下次 open/reload 才计入。
10. 授权与探针状态**只存在于内存**，不持久化（Step 4 的约定；重启即失效）。

---

## 7. 与规格字面的取舍

1. **`RAW_USAGE_UNAVAILABLE` 不参与 `verdict`**：它每条记录都恒有，若按字面把它算进
   `unverifiable`，则永远不会有 `consistent`（验收测试 5 要求 `consistent`）。因此把它当作
   能力标记，只出现在 `checks` 里。
2. **`REASONING_GT_OUTPUT` 归入 `disagrees`**：规格的 verdict 优先级列表没列它，但它是硬不一致，
   验收测试 9 要求 `disagrees`，故加入。
3. **尾部半行修复选"补 `\n` + `tail-repair` 记录"这条更简单的路线**（规格给出的两种之一）。
4. **attempt 级 `errorClass` 有防御性来源**：真实 durable 事件通常不带失败（失败在
   `llm/retry.failure` 或 `turn/end.reason.error`，后者写 audit 归属），因此实现额外认
   `data.failure` / `data.error` 里的 `code`/`status`/`requestId`（**不读 `message`**），
   使"失败 attempt 本身带错误"的场景也能落成 `FAILED_ATTEMPT`。测试 11 走这条路径。
5. **store open 前的事件先有界缓冲（≤256）再按原序重放**：因为 hashKey 要等 store 打开后才有，
   而监听器又不能 await 磁盘。溢出计入 `preOpenDropped`。正常启动时 store 打开只需毫秒级，
   缓冲通常为空。
6. **route 只认 `request/header`**：`request/context` 也会被采集（留给 Step 2+），但不用于
   routeKey，避免"header 缺失"被 context 掩盖成"已知"。
7. **测试里 state.ts 不运行时导入 redact.ts**：Node 24 类型剥离不会把 `./redact.js` 重写为
   `.ts`，`node --test` 直接跑 `.ts` 时跨文件运行时导入会解析失败；因此 state.ts 只用
   `node:crypto` 的 `randomBytes(32)`（与 `redact.generateHashKey` 等价），跨文件依赖一律
   `import type`（编译期擦除）。
8. **`tests` 额外断言折叠进 18 条**：延迟计算、8 KiB 拒绝、权限位都作为现有测试的附加断言，
   保持验收要求"18 条测试"。

---

## 8. 代码结构

```
src/types.ts     # DSH 契约的结构化本地副本（不 import DSH 私有类型）
src/redact.ts    # HMAC-SHA256 伪名化；hashKey 引导
src/state.ts     # JsonlFile（串行 + 文件锁 + 半行修复）、Store、storeDir 解析
src/observe.ts   # 纯计算采集器：幂等、usage 取值、checks/verdict、有界队列
src/trajectory.ts# 工具轨迹 + 循环检测（纯计算，Step 2）
src/index.ts     # 插件入口：Config 解析、store、drain、/mqg、mqg_status
tests/fixtures.ts     # 合成事件构造器（无真实 Prompt）
tests/mqg.test.ts     # Step 1 的 19 条验收测试（含真机注册契约形状回归）
tests/trajectory.test.ts# Step 2 的 22 条验收测试（轨迹 / 规则 / 脱敏 / 有界 / status）
cordis.patch.yml # profile 加载行（含默认 config）
```

后续步骤的落点（本阶段**故意不创建**）：`src/gate.ts`（Step 4）。

## 9. 集成验证记录（主代理复核）

Step 1 交付后，主代理对子代理的实现做了独立复核，修正了一处**真机会失效**的契约错误：

- **问题**：`mqg_status` 工具最初按 `{ name, description, parameters, handler }` 注册。
  但本机真实契约 `@deepseek-ai/dsh-tools/src/contracts.ts:26-40` 要求
  `output: { schema, render }` **必填**、执行函数叫 `execute(args, exec): Promise<unknown>`，
  根本不存在 `handler` 字段 —— 这样注册的工具在真机上不可调用。
- **修正**：改为 `output.schema + output.render + execute`；`statusValue()` 返回结构化对象
  （受 `output.schema` 约束），`render` 负责投影成模型可见文本。
- **回归**：新增测试 19，用假 `ctx` 断言命令用 `handler`、工具用 `output + execute`，
  并显式断言工具**不携带** `handler` 字段。

同时把 `src` 内部相对导入改成 `.ts` 扩展名（`tsconfig` 开 `allowImportingTsExtensions` +
`rewriteRelativeImportExtensions`）：这样 `node --test` 能直接跑 `src/*.ts`，
而 `tsc` 产出的 `lib/*.js` 会被重写回 `.js` 扩展名，两种运行方式同时成立。

---

## 10. Step 2：Coding 工具轨迹与循环检测

Step 2 只增加**纯计算**的旁路：`src/trajectory.ts` 消费 `tool/call`、`tool/result`、`turn/end`
三类事件，产出 `ToolRecord`（→ `telemetry.jsonl`）、`ToolSignal` / `ToolRuleStatus`
（→ `audit.jsonl`）。它和 Step 1 的 `Observer` 在 `onSessionEvent` 里**并列**，两者都同步、
零磁盘、零网络；记录仍旧只 push 进有界队列，由 drain 循环落盘。

### 10.1 事件契约与配对

```ts
'tool/call':   { turn, step, callId, name, arguments }        // arguments 原始未解析 JSON 字符串
'tool/result': { turn, step, message: { source: { kind:'tool', callId }, isError? }, error?: { code } }
```

- **`tool/call` 只登记，不产记录**；`tool/result` 到达时才产出一条记录（`durationMs` =
  两者 `event.time` 之差）。
- **未配对**（取消 / 崩溃 / 未完成）：`turn/end` 时把该 turn 内剩余的 call 补成
  `status:'error'`、`errorClass:'CALL_ABANDONED'`，**每次最多 32 条**，随后清空。
- `turn` 发生变化（没有收到 `turn/end` 就跨 turn）也会先补 `CALL_ABANDONED` 再隔离窗口，
  避免崩溃后残留的 pending 永远占内存（每会话 pending ≤ 64，超出丢最旧）。
- **幂等**：同一 `callId` 的 `tool/result` 重复投递只产一条记录（每会话有界 set ≤ 256）。

### 10.2 family / mutating / target（未知一律 other + fail-closed）

| 工具名 | family | mutating | target 取法 | targetKind |
| --- | --- | --- | --- | --- |
| `read`、`read_image`、`glob`、`grep` | read | false | `file_path` / `path` / `pattern`（按此顺序取第一个存在的） | path |
| `write`、`edit`、`str_replace_editor` | write | true | `file_path` / `path` | path |
| `pwsh`、`bash`、`terminal` | exec | 默认 **true**（见下） | `command` 的第一个词 | verb |
| `web_fetch` | network | false | `url` 的 `protocol//host` | url |
| `web_search`、`meme-search__search` | network | false | `query` | name |
| `mqg_status` | other | false | — | — |
| 其他（MCP、子代理、脚本…） | other | **true** | — | — |

- **exec 的 mutating 是 fail-closed**：只有第一个词落在只读白名单
  `['ls','dir','cat','type','head','tail','echo','pwd','whoami','grep','rg','find','stat','wc']`
  才是 `false`。`git`/`npm`/`pnpm`/`node`/`tsc`/`python` 这些**能改状态**的词**故意不在**白名单里。
  这是**静态启发式，不是命令语义解析**：引号、管道、包装器、绝对路径等无法可靠解析的写法
  一律按 `mutating:true`。
- 规范化（纯字符串、零 I/O，**不解析符号链接**）：
  - path：`\`→`/`、折叠重复 `/`、去尾部 `/`、`toLowerCase()`
  - url：只取 `protocol//host`（丢弃 path/query，最小化摘要输入）；`new URL` 失败则退回整串
  - verb：按空白取第一个词、去首尾引号、`toLowerCase()`
- **所有 `args` / `target` 都是 HMAC digest**（12 hex），原始参数 / 真实路径 / URL / 查询词
  永不进状态、永不落盘。target 的规范化原文只活在 `#profile()` 的栈上，立刻被 HMAC 吃掉。
- `args` 的摘要输入是 `tool + '\0' + 稳定键序 JSON`（对象键按字典序序列化，避免插入顺序
  导致同义参数不同摘要）；`JSON.parse` 失败则用原始字符串；序列化后 > **256 KiB** 时取前
  256 KiB 并追加 `|len=<总字节数>`（保留长度形状，避免不同长文撞摘要）。

### 10.3 循环检测（四条规则 + 排除 + 能力缺口）

状态按 `sessionKey` 隔离（本机 `session.id` 与 agent 1:1，因此 session 隔离即 agent 隔离），
窗口按 `turn` 隔离并在"已验证进展"处截断。**每会话窗口 ≤ 24 条，全局 ≤ 512 会话**。

- **进展（progress）** = `status:'ok'` 且 `mutating:true`，或 `status:'ok'` 的 `network` 记录。
  只读成功**不算**进展。progress 会清空循环窗口（于是"中间没有 progress"由窗口构造天然保证）。
- **规则 1 `LOOP_REPEAT_FAILURE`**：窗口尾部 3 条 `(tool, args, errorClass)` 全同且都是失败。
- **规则 2 `LOOP_PATTERN_AB` / `LOOP_PATTERN_ABC`**：最近 6 条里出现 `A B A B A B`、
  最近 9 条里出现 `A B C A B C A B C`（按 `(tool,args)` 判等，ABC 要求两两不同）。
- **规则 3 `SCHEMA_FAILURE_STREAK`**：最近 10 次尝试（独立环形缓冲，不受 progress 截断）中
  ≥3 条 `errorClass === 'INVALID_ARGS'`，**跨越阈值**时发一次。
  该规则**依赖 `INVALID_ARGS` 这一唯一可程序化标识**（来自 `defineTool` 的 schema 校验，
  MCP/raw 工具没有）；若该会话从未观测到 `INVALID_ARGS`，规则标 `unavailable`，
  原因 `NO_VALIDATION_EVENT_SOURCE`，并在 `turn/end` 写一条 `tool-rule-status`。
  **绝不把"没有证据"当成"0 次失败"。**
- **规则 4a `REPEAT_EDIT_FAILURE`**：窗口尾部 3 条都是同一 target 的 `write`/`edit` 失败
  （中间夹一条该 target 的成功 read 就会打断——成功 read 不是 progress，仍留在窗口里，
  所以"没有新的只读证据"是自然满足的；该 target 的成功修改是 progress，会清窗）。
- **规则 4b `SAME_ERROR_NO_ADJUST`**：窗口尾部 3 条同一 `errorClass`（跨工具也算）。

排除项（**不进循环窗口**，只在统计里计数）：

| 排除 | 条件 |
| --- | --- |
| `EXCLUDED_READ_AFTER_WRITE` | `write`/`edit` 成功后对同一 path 的 `read`（成功后消费掉，避免每次读都被豁免） |
| `EXCLUDED_POLLING` | 同一 `read` target 连续 ≥3 次成功；第 3 次起排除，并把窗口尾部同 target 的轮询记录一并摘掉 |
| `EXCLUDED_TEST_ITERATION` | `exec` 第一个词属于 `['pytest','npm','pnpm','yarn','cargo','go','make','dotnet','tsc','node']` 的连续调用；**最多豁免 5 条**（第 2..6 条），越界不再豁免 |

信号去重：同一 `(session, turn, rule, evidence.tools 排序后 join)` 在同一 turn 内只发一次
（每会话有界 set ≤ 64 键）。

### 10.4 能力缺口（必须报告，不是"没实现"）

| 缺口 | 原因 | 说明 |
| --- | --- | --- |
| 用户明确要求的重复 | `NO_USER_INTENT_SIGNAL` | `session/event` 不携带任何用户意图字段，无法区分"模型死循环"与"用户要求重复" |
| 父子 agent 身份 | `NO_PARENT_AGENT_SIGNAL` | `session/event` 的回调只给 `session`；父会话关系要 `ctx.subagents.rootOf()`，而事件里没有 agent 对象。本机 `session.id` 与 agent 1:1，父子天然分属不同 session，因此按 session 隔离即不会混算，但**无法证明**这一点 |

`/mqg status` 的 `rules:` 段会**显式列出**这两条 `unavailable:<REASON>`；`capabilities` 段同时有
`schemaValidation: 'invalid-args-code-only'`、`parentAgentLink: 'unavailable'`、`userIntentSignal: 'unavailable'`。

### 10.5 记录形状（telemetry / audit）

```json
{"kind":"tool","v":1,"t":1733745601250,"session":"…","agent":"…","turn":1,"step":1,
 "call":"…","tool":"edit","family":"write","mutating":true,"args":"…","target":"…",
 "targetKind":"path","status":"ok","durationMs":250}
```

```json
{"kind":"tool-signal","v":1,"t":1733745603000,"session":"…","agent":"…","turn":1,
 "rule":"LOOP_PATTERN_AB","evidence":{"window":6,"count":3,"tools":["read","edit"],
 "targets":["…"],"errorClasses":["ENOENT","EACCES"]},"severity":"signal"}
```

```json
{"kind":"tool-rule-status","v":1,"t":1733745609000,"session":"…",
 "rule":"SCHEMA_FAILURE_STREAK","available":false,"reason":"NO_VALIDATION_EVENT_SOURCE"}
```

`evidence.targets` 最多 3 个、`tools` / `errorClasses` 只有字面量（工具名与结构化错误码），
**没有任何参数原文**。

### 10.6 统计（`statusValue().trajectory`）

`toolCalls` / `toolErrors` / `errorRate` / `abandoned`、`byFamily`（calls+errors）、
`topErrorClasses`（最多 5 个，直方图键 ≤ 16，溢出归 `OTHER`）、`latency.p50` / `p95`
（有界样本 ≤ 256）、`excluded`（三类计数）、`signals`（总数 + 按规则）、
`sessions`（active/evicted）、`windowMax`、`rules`（`available` / `unavailable:<REASON>`）。

有界性：全局 ≤ 512 会话（最久未活动淘汰并计 `evicted`）、每会话窗口 ≤ 24、pending ≤ 64、
已投递 result 的 callId ≤ 256、信号去重键 ≤ 64、延迟样本 ≤ 256（每会话 ≤ 32）。

### 10.7 接线与热路径

- `onSessionEvent` 里 `Observer` 与 `Trajectory` **并列**调用，两者都同步纯计算，
  **绝不 await 磁盘**；记录只 push 进有界队列。
- store 未就绪时事件先进有界缓冲，open 后按**原序**同时重放给两者（Step 1 行为不变）。
- `PendingRecord` 扩展为
  `{target:'telemetry'; record: UsageRecord | ToolRecord}` /
  `{target:'audit'; record: ErrorAttribution | ToolSignal | ToolRuleStatus}`。

### 10.8 实测结果

```
pnpm run check   → src 与 tests 两个 tsconfig 均零错误
pnpm run build   → lib/{index,observe,redact,state,trajectory,types}.js
node --test tests/mqg.test.ts tests/trajectory.test.ts → tests 41 / pass 41 / fail 0
                 （Step 1 的 19 条 + Step 2 的 22 条）
```

> 注意：`package.json` 的 `test` 脚本目前仍是 `node --test tests/mqg.test.ts`（只含 Step 1）。
> 要把 Step 2 的 22 条纳入 `pnpm run test`，需要把它改成 `node --test`（Node 24 会自动发现
> `tests/*.test.ts`）或显式列出两个文件。该文件不在 Step 2 的允许修改清单里，故由主代理在集成时统一处理。

### 10.9 与规格字面的取舍

1. **只读动词白名单**：SPEC §3.2 的表格文字把 `git`/`node`/`npm`/`pnpm` 等列进白名单，
   但同段紧接着要求"它们能改状态，所以只有纯观察类动词进白名单"。实现取**更保守**的 14 个
   纯观察动词，其余（含无法解析的 exec）一律 `mutating:true`。
2. **`testIterStreak` 不被 progress 清零**：测试迭代的成功 exec 本身就是 progress，
   若按"progress 清空所有连续计数"处理，"连续 5 条测试迭代"的豁免永远累计不起来。
   实现只在"下一条记录不再是测试迭代类 exec"时清零（窗口本身仍被 progress 清空）。
3. **规则 3 用独立环形缓冲**：`最近 10 次尝试` 按字面实现，不跟随循环窗口的 progress 截断
   （否则"10 次"会被 progress 截短，规则几乎不可能触发）。规则 3 的信号只在跨越阈值时发一次。
4. **规则 3 的可用性记录也会在"变为可用"时上报一次**（`available:true`），便于审计看出
   `INVALID_ARGS` 证据是从哪个 turn 开始存在的；规格只要求 unavailable 时上报，
   多这一条不改变任何判定。
5. **POLLING 会回溯摘掉窗口尾部的轮询记录**：规格要求排除项"不进循环窗口"，但前两条
   轮询在读第 3 条之前无法判定。实现于第 3 条成功读到达时，把窗口尾部同 tool+target 的
   成功读一并移除，避免轮询污染循环判定。
6. **`step` 取 `tool/call` 的 step**：`tool/result` 自带的 step 与 call 一致，用 call 的
   step 保证配对记录与登记信息一致（result 缺失 step 时也不会写成 0）。
7. **`schemaRuleReported` / `gapsReported` 按会话去重**：`tool-rule-status` 每会话最多
   3~4 条（规则 3 一条、两条缺口各一条，规则 3 可用性变化时再一条），不会每个 turn 刷一遍。
8. **abandoned 同时计入 `toolCalls` / `toolErrors`**：`CALL_ABANDONED` 既是一次工具调用也是
   一次工具错误，另有独立的 `abandoned` 计数，三个数字都可解释。
