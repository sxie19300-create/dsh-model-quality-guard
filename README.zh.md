# dsh-model-quality-guard（MQG v0.3.2）· 中文完整说明

DSH 原生 Cordis 插件：**被动观测模型质量信号 → 用合成探针做 Go/官方同题对照 → 确认降级后只对高危工具加门禁**。

零额外请求做观测；探针默认关闭，需要你显式声明预算事实才启用；门禁只在已确认降级时生效。

```
L0 被动观测（零请求）        L1/L2/L3 主动对照（默认关闭）        门禁（仅 DEGRADED）
─────────────────────────    ────────────────────────────────    ────────────────────
usage / 工具轨迹 / 循环信号   合成题重放，本地确定性评分            四类高危 + 一次授权
问题规模信号（截断可信）      精确 McNemar 三层阈值                pre-execute + guard
→ 足以产生 MODEL_SIGNAL      仅当用户声明单价与 Go 额度才真跑        → 拒绝带可读 ID
```

---

## 1. 安装

```powershell
# 方式 A：装进当前 profile（推荐，DSH 会写 profile 并热装载）
#   在 DSH 里用 plugin_manager install_bundle，target 指向本目录绝对路径。

# 方式 B：手动挂载（不推荐手工改 profile，仅供理解）
#   把 cordis.patch.yml 的 insert 块合并进 profile 的 cordis.patch.yml
```

插件不依赖 DSH 私有类型（打包版没有 `.d.ts`），唯一的运行时依赖是
`@deepseek-ai/dsh-atomic-write`（跨进程文件锁 + 原子替换）。

**运行时依赖的都只是服务接口**：`commands`、`tools` 在 `inject` 里硬声明；
`llm`、`workingDirectory` 用 `ctx.get()` 可选探测，缺失时降级而不是崩溃。

---

## 2. 配置

全部字段在 `cordis.patch.yml` 里有注释版模板。默认值即规格 §四-5。

### 2.1 开关

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。关闭后不采集、不注册门禁监听 |
| `activeAuditEnabled` | `false` | **真实主动审计总闸**。默认关；关着时 `/mqg check` 一律安全跳过 |
| `storeDir` | `''` | 留空 = `$DSH_HOME/model-quality-guard` |

### 2.2 探针两侧路由

| 字段 | 默认 |
|---|---|
| `goProvider` / `goModel` / `goReasoningEffort` | `''` / `''` / `high` |
| `officialProvider` / `officialModel` / `officialReasoningEffort` | `''` / `''` / `high` |

**默认留空是刻意的**：具体 provider 与 model 属于你的部署环境，代码里不内置任何
真实路由，否则装到别人机器上会悄悄打到错误的地方。未配置时 `/mqg check` 直接返回
`ROUTE_NOT_CONFIGURED` 并列出缺哪几项，不会发请求、也不会占预算。

在你自己 profile 的 `cordis.patch.yml` 里用同一 entry id 覆盖即可：

```yaml
- id: model-quality-guard
  config:
    goProvider: <你的订阅通道 provider>
    goModel: <两侧同名的模型>
    officialProvider: <你的官方通道 provider>
    officialModel: <两侧同名的模型>
```

两侧必须 **model 与 reasoningEffort 都相同**才可比；不通名时 L2/L3 会直接返回
`ROUTE_NOT_COMPARABLE`，而不是偷偷比较不同模型。

### 2.3 预算

`maxRoutineRequestsPerDay: 12`、`maxProbeInputTokens: 1500`、`maxProbeOutputTokens: 512`、
`maxOfficialCostPerDayUSD: 0.05`、`maxOfficialCostPerMonthUSD: 1`、
`maxGoAuditAllowancePercent: 1`、`minRemainingGoAllowancePercent: 20`、
`allowExtraUsage: false`、`allowPaidFallback: false`。

### 2.4 预算事实（官方单价**不用你填**）

官方单价**内置在 `src/pricing.ts`** 里，带采集日期与来源：

| 官方（元/百万 token） | 缓存命中输入 | 缓存未命中输入 | 输出 |
|---|---|---|---|
| `deepseek-flash` 空闲 / 高峰 | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| `deepseek-v4-pro` 空闲 / 高峰 | 0.15 / 0.30 | 4.5 / 9.0 | 13.5 / 27.0 |

预留一律取**最坏**：用「缓存未命中输入 + 输出」、默认按**高峰**价，再按 `cnyPerUsd`
（默认 7.2）折成预算所用的美元。按 maxProbeInput 1500 / maxProbeOutput 512 算：

| 档位 | 官方 Pro 最坏 | 官方 Flash 最坏 |
|---|---|---|
| L2（官方 6 次） | $0.0228 | $0.0059 |
| L3（官方 12 次） | $0.0455 | $0.0118 |

都低于 `maxOfficialCostPerDayUSD: 0.05`，所以 L2/L3 拿到授权即可跑，无需手工估价。

Go（订阅制）通道的单价也内置了（以 `deepseek-v4.1-flash` 为例：输入 $0.30 / 输出 $1.20，
60% off 后 $0.12 / $0.48），但它**不参与费用闸门** —— Go 走的是订阅额度，
闸门看的是额度占比而不是钱。

| 字段 | 默认 | 说明 |
|---|---|---|
| `officialInputUSDPerMTok` / `officialOutputUSDPerMTok` | `0` | `0` = 用内置价目表。只有表里没有的模型才需要手填，否则官方审计被 `COST_UNCOMPUTABLE` 拒绝 |
| `cnyPerUsd` | `7.2` | 汇率会波动，可覆盖 |
| `officialPriceWindow` | `peak` | `peak` 最坏；`off-peak` 更省但可能低估 |
| `goRoundAllowancePercent` | `0` | **必须你声明**（DSH 无 Go 额度接口）；0 = 拒绝真实审计 |
| `goRemainingPercent` | `100` | 仅用于提示 |

### 2.5 授权与验收

| 字段 | 默认 | 说明 |
|---|---|---|
| `unlockOperatorVerified` | `false` | 本机命令不携带可校验发起者，默认 `/mqg unlock` 一律拒绝 |
| `reasoningProxyEnabled` | `false` | **V0.3 可选 Proxy 轨道**：只做有界 UTF-8 字节计数，绝不保存/缓存/哈希/外发思考正文 |
| `debugForceDegradedProviders` | `[]` | **仅验收用**，把指定 provider 当 DEGRADED。只会让门禁更严，不会放宽 |

### 2.6 有界保留与定时清理（V0.3.2）

| 字段 | 默认 | 说明 |
|---|---|---|
| `retentionDays` | `30` | telemetry 与非预算 audit 记录的最大保留天数（1–3650）；预算记录至少保留 40 天 |
| `retentionIntervalMinutes` | `60` | 定时维护周期，分钟（1–10080）；启动时也会立即执行一次 |
| `telemetryMaxBytes` | `8388608` | `telemetry.jsonl` 硬字节上限（8 MiB），超限时只保留最新后缀 |
| `auditMaxBytes` | `8388608` | 非预算 audit 记录的软上限；预算记录优先保留 |

保留规则：`telemetry.jsonl` 同时按年龄和大小裁剪；`audit.jsonl` 的非预算记录按年龄/大小裁剪，
`budget-*` 记录至少保留 40 天并优先于软上限（预算正确性优先，极端情况下会报告 `overCap`）；
`state.jsonl` 只保留 `meta`/`store`、每路由最新快照与仍需要的兜底转移，旧快照/转移不再累积。
压缩 audit 后会原地 reload 账本快照，释放旧预留在内存中的占用。损坏或未换行文件会被跳过，不重写。
最近一次维护结果在 `/mqg status` 的 `retention` 段（仅内存，不再追加一条日志记录）。

---

## 3. 命令与工具

### `/mqg status`

一段式只读报告，稳定顺序，不含任何正文。段落：

- `enabled` / `storeReady` / `activeAuditEnabled` / `storeDir` / `files` / `repairs` / `corrupt`
- `queue`（有界队列与丢弃计数）
- **`quality`**：状态机 routes / states / 每路由 `state`、`pass`、`fail`、`gate`、`baseline`、`lastRound`，以及 `budget.day` / `budget.month` / `budget.unsettled`
- **`modelSignal`**：`reasoning` / `truncation` 可用性、groups / samples / readyGroups、排除计数
- `sessions` / `routes`
- `capabilities`：本机能力事实（见 §7）
- **`trajectory`**：工具调用数、错误率、按 family 计数、Top 错误类、p50/p95 延迟、排除计数、信号计数、**每条规则的可用性**
- **`gate`**：guard 是否注册、unlock 策略、统计、**待授权列表（带 ID）**、覆盖范围与已知缺口
- **`channelAudit`**：对接状态（本机恒 `linked: false`）+ 建议

`operator: unverified` 与 `authorization:` 行是**硬性存在**的，不会因为配置而消失。

### `/mqg check [1|2|3] [confirm]`

- `1`（默认）：2 次 Go 请求，建立/刷新能力基准
- `2`：6 组配对 = 12 次请求，确认是否降级
- `3`：12 组配对 = 24 次请求，**必须**写 `/mqg check 3 confirm`

命令是同步返回的（不会挂住对话），轮次在后台跑，结果写 `audit.jsonl` 并在
`/mqg status` 的 `quality` 段体现。

### `/mqg unlock <id>`

为一次拒绝授予**同一操作**在 5 分钟内的**一次**执行机会。ID 见 `/mqg status` 的
`gate.pending`。

- 默认返回 `OPERATOR_UNVERIFIED`（本机无法证明命令发起者）
- 允许后：参数、目标、路由、会话、agent 任一变化都失效；重启或插件重载立即作废
- pre-execute 只放行不消费，**消费发生在同步 guard 内**，所以被 abort 的调用不会烧掉授权

### `mqg_status`（模型工具，只读）

返回与 `/mqg status` 同源的 JSON。**不触发**调度、联网、授权、预算变动或状态变更。

---

## 4. 数据文件

只有三份长期文件，都在 `storeDir`：

| 文件 | 内容 |
|---|---|
| `telemetry.jsonl` | L0 白名单数据：usage 记录、工具轨迹 |
| `audit.jsonl` | 探针轮次、预算预留/结算、信号、规则可用性、配置诊断、渠道审计建议 |
| `state.jsonl` | 状态转换、路由快照、`{kind:'meta'}`（hashKey）、`{kind:'store'}` |

写入保证：

- 进程内 Promise 链串行化 + 跨进程 `<file>.lock` 互斥（`withFileLock`）
- 追加用 `appendFile`；**不**用整文件替换（会丢并发追加）
- 文件 `0o600`、目录 `0o700`
- 单条记录 > 8 KiB 直接拒绝
- **末尾半行**：忽略 + 报告 + 补 `\n` 使其单独成行 + 追加 `tail-repair` 记录（含 sha256 与字节数），修复后继续可追加
- **中间损坏**：报告行号，并把受影响的状态/预算标为不可用；`flush()` 抛 `MQG_STATE_CORRUPT`、`reserve()` 返回 `LEDGER_CORRUPT` —— **绝不按空白状态继续**
- 提供 `compactJsonl`（同锁 + 原子整文件替换，临时文件不成为第四个数据源）；V0.3.2 起由定时保留任务自动调用（见下）

### 定时有界保留（V0.3.2）

- 启动时立即执行一次，之后每 `retentionIntervalMinutes`（默认 60 分钟）执行一次；`enabled:false` 不启动。
- `telemetry.jsonl`：默认 `retentionDays:30` + `telemetryMaxBytes:8 MiB` 双重上限，只保留最新后缀。
- `audit.jsonl`：非预算记录按 30 天 / 8 MiB 软上限；`budget-*` 至少保留 40 天并优先保留。预算记录本身超过软上限时保持安全优先并报告 `overCap`（仍受 40 天保留期约束）。
- `state.jsonl`：只保留 `meta`/`store`、每路由最新 `route-snapshot` 与没有快照路由的最新 `transition`；旧历史和 `tail-repair` 不再累积。
- 压缩 audit 后在锁内 `BudgetLedger.reload()`，让内存中的旧预留快照同步缩小。
- 损坏/未换行文件跳过重写；维护结果只进内存 status 的 `retention` 段，不向 audit 追加记录。

### 脱敏

- 所有 session / agent / callId / 参数 / 目标 / 请求 ID / routeKey 都是
  `HMAC-SHA256(hashKey, kind + '\0' + raw)` 的截断串，**不可逆**
- `hashKey` 是 32 字节随机，只存在 `state.jsonl` 的第一条 `meta` 记录里
- **绝不落盘**：Prompt 正文、reasoning 原文、工具参数/结果正文、模型答卷、自由文本错误、密钥、凭据头、带凭据或查询串的 URL
- 默认只读 `usage` / `finish` 两类 stream chunk；`text-chunks` / `reasoning-chunks` / `*-delta` 的内容字段**不访问**
- **V0.3 Proxy 例外**：仅当 `reasoningProxyEnabled: true` 时，在同一个 `session/event` 处理内同步统计可见思考文本的 UTF-8 字节数（有界、不排队、不缓存）；启动缓冲进入前已剥离思考正文，缓冲内不存在正文

---

## 5. 状态机

| 从 | 到 | 条件 |
|---|---|---|
| UNKNOWN | HEALTHY | 首轮有效 L1 PASS（建立初始基准） |
| UNKNOWN / HEALTHY | SUSPECT | L1 FAIL，或有效 `MODEL_SIGNAL` |
| SUSPECT | HEALTHY | 连续两轮有效 L1 PASS，且（有待清除 L0 信号时）该信号已被**同一规则 + 可比分组 + 新鲜 NORMAL 证据**清除；仅由 L1 失败进入的 SUSPECT 不需要 `l0SignalCleared` |
| SUSPECT | DEGRADED | L2/L3 全部配对有效且达确认标准 |
| DEGRADED | RECOVERING | 用户授权的 L3 恢复轮满足恢复标准 |
| RECOVERING | HEALTHY | 后续连续两轮 L1 PASS |
| RECOVERING | DEGRADED | 后续有效 L1 FAIL |
| UNKNOWN/HEALTHY/SUSPECT | UNKNOWN | 基准 > 30 天，或配置变得不可比 |

补充规则：`INCONCLUSIVE` 与 `TECHNICAL_FAILURE` **不改状态**（后者也不动 streak）；
可用性故障 / 预算耗尽 / 换路 / 重启**不得**解除已有降级；旧路由的未解除降级记录
永久保留；`RECOVERING` 无法完成复核时保留原降级证据。

**门禁只在 DEGRADED 激活，进入 RECOVERING 即暂停，复测有效失败即恢复。**

---

## 6. 探针与统计

六类合成题：代码输出预测、Bug 定位、算法状态追踪、依赖拓扑、结构化虚拟工具调用、
虚拟代码库跨文件查找。每类 8 个模板，`mulberry32` 确定性 PRNG，同
`(level, seed, bankVersion)` 必然产出同一轮。

- L1：2 题（不同类），只发 Go
- L2：6 组配对（六类各 1），两侧各 6 次
- L3：12 组配对（六类各 2），两侧各 12 次

评分是**纯函数**，只做静态期望值比较，**绝不执行**模型生成的任何内容。

精确单侧 McNemar，`p = P(Binom(b+c, 0.5) ≥ b)`，`b+c = 0` 时 `p = 1`：

| 结果 | b | c | m | p | Δ (n=6) | maxP=0.05 |
|---|---|---|---|---|---|---|
| `6:0` | 6 | 0 | 6 | 0.015625 | 1.000 | CONFIRMED |
| `5:0` | 5 | 0 | 5 | 0.03125 | 0.833 | CONFIRMED |
| `4:0` | 4 | 0 | 4 | 0.0625 | 0.667 | NOT_CONFIRMED |
| `5:1` | 5 | 1 | 6 | 0.109375 | 0.667 | NOT_CONFIRMED |
| L3 `8:1` | 8 | 1 | 9 | 0.01953125 | 0.583 | CONFIRMED |

确认 DEGRADED 需要**三层同时满足**：全部配对有效、官方对照达最低合格线
（L2 ≥5/6、L3 ≥8/12）、`Δ ≥ 0.50` 且 `p ≤ 0.05`。
L3 恢复需要官方 ≥10/12 且 `b ≤ 1`。

觉得"5:0 就降级"太激进？把 `ConfirmationPolicy.maxP` 调到 `0.02`
（`6:0` 仍确认、`5:0` 变不确认）。**不要**改 p 的累加下界来制造结论。

---

## 7. 本机能力事实（决定哪些功能可用）

这些是 Step 0 逐项核验的结论，`/mqg status` 的 `capabilities` 段会原样显示：

| 能力 | 本机结论 | 影响 |
|---|---|---|
| `rawUsage` | **本机不可得**（宿主持久化层无 Provider 原始 usage 通道）→ 按路由恒为 `not-observed` | 只能做归一化内部一致性校验（缺失 ≠ 0） |
| `reasoningField` / `proxyField` | **按路由实际观测**：`available` / `missing` / `not-observed`（Proxy 另有 `disabled`） | Usage 轨道缺字段时诚实报缺失；Proxy 只在显式开启后可用；截断规则可用 |
| `providerRequestId` | **仅失败路径**从响应头取（按路由观测为 `available` / `not-observed`） | 成功请求无法与权威账单对账，只报"计数异常/计费待核对" |
| `goChannel` | 按被动观测报告 | `observed` / `not-observed`（绝不主动探测） |
| `schemaValidation` | 只有 `defineTool` 工具抛 `INVALID_ARGS` | 该循环规则只对这类工具计数，MCP/raw 工具不纳入 |
| `parentAgentLink` | **不可用**：`session/event` 不携带 agent，`exec.parent` 是不透明 token | 按 session 隔离（父子天然不同 session），但无法证明父子关系 |
| `userIntentSignal` | **不可用**：无任何"用户明确要求重复"的信号 | 该排除规则标 unavailable，不静默当成"0 次" |
| 操作者身份 | **不可验证**：`command/run.source` 硬编码 `user`，`principalOf(owner)=undefined` | 停用依赖人工授权的动作；`/mqg unlock` 默认只拒不放 |
| channel-audit | **插件不存在** | 只产本地建议，绝不假装对接 |
| 货币费率 / Go 额度 | **无接口** | 必须由用户显式声明，否则拒绝真实审计 |

### 门禁覆盖与缺口

覆盖：原生工具（按名字+参数分类）、MCP（按未知副作用处理）、子 Agent 委派、间接执行（shell 命令启发式）。

**已知同步不可验证**（`/mqg status` 会列出来）：
- Windows 重解析点/符号链接指向不明（根内路径标 `:SYMLINK_UNVERIFIED`）
- 文件大小未知（标 `:SIZE_UNVERIFIED`）
- MCP 参数语义不透明
- shell 语义只是启发式，不是解析器

因此**未知一律 fail-closed**。

---

## 8. 代码结构

```
src/types.ts            DSH 契约的本地结构副本 + 记录类型 + 配置
src/redact.ts           HMAC-SHA256 伪名化
src/state.ts            JsonlFile（串行+锁+半行修复）、Store、compactJsonl
src/retention.ts        定时有界保留：年龄/容量裁剪、预算优先、state 最新快照
src/observe.ts          纯计算采集器：usage、幂等、checks/verdict、模型信号接缝
src/trajectory.ts       工具轨迹 + 四个规则族的六条循环信号 + 三类排除 + 两条可用性缺口
src/pricing.ts          内置价目表与官方单价换算
src/modelsignal.ts      L0 模型信号（reasoning 比例 + 截断）
src/statemachine.ts     能力状态机 + 重放 + 30 天到期 + 待办过期
src/ledger.ts           联合预算账本（reserve→execute→settle）
src/gate.ts             四类高危分类 + 拒绝 ID + 一次性授权
src/probe.ts            六类题库 + 确定性评分 + 精确 McNemar
src/transport.ts        真实 llm 通道（只读 text-delta / finish / usage）
src/scheduler.ts        /mqg check 的轮次编排与每日首启判定
src/channel-audit.ts    DEGRADED 后的本地渠道审计建议
src/index.ts            接线：生命周期、drain、命令、工具、status
```

`lib/` 是编译产物，**被 git 跟踪**：DSH 运行时直接加载 `./lib/index.js`，
这样免构建即可安装。

---

## 9. 测试与验收

```powershell
pnpm run check   # 两份 tsconfig（src + tests）零错误
pnpm run build
pnpm run test    # 388 条
```

覆盖：重复流式快照、缓存桶、不同 attempt、取消、缺字段、白名单脱敏、有界状态、
半行修复、并发追加、四个规则族的六条循环信号、三类排除、状态机全部转移与损坏、预算每个拒绝原因
与并发不超支、门禁四类分类与脱敏、一次性授权原子性、六类题库可复现与评分、精确 p 值
边界、调度判定顺序、真实通道只读字段约束、渠道审计四类字段约束。

真机验证见 [docs/evidence/](docs/evidence/)，复现方法见 [docs/VERIFICATION.md](docs/VERIFICATION.md)：
- `gate-real-pipeline.txt`：用本机安装的**真实 `ToolExecutionPipeline`** 验证
  「pre-execute 拒绝阻止工具体」「别的监听器 allow 撤不掉 guard 拒绝」「授权恰好用一次」
- `real-host.txt`：完整插件在真实 DSH 宿主里装载、采集真实 attempt、正确归类真实失败

V0.3 另做了真实宿主验收：双路由（订阅 Go 路由 + 官方 account 路由）被动采集（含完整思考流
与 Proxy 字节计数）、28,878 字节真实思考正文零泄漏、门禁 16/16 + 真机高危 `pwsh` 拦截，以及一次
真实 `/mqg check 1`（Go=2/官方=0，L1 PASS，`UNKNOWN → HEALTHY`，预算预留与结算）。
**未真机验收**：Phase 6B（`/mqg check 2` 配对闭环，因当日 routine 上限与双侧模型不匹配跳过）、
真实 `reasoningTokens`、真实 `max-tokens` 截断、交互式热重载（HMR）。逐项边界见
[CHANGELOG.md](CHANGELOG.md) 的 `0.3.0` 节；`0.3.1` 节记录正确性与性能修复，`0.3.2` 节记录自动有界保留（均仅自动测试与本地微基准，未新增真机主动验收）。

安全与数据边界另见 [SECURITY.md](SECURITY.md)，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 10. 限制（如实列出）

1. **默认不会主动发任何请求**。L1/L2/L3 全部需要 `activeAuditEnabled: true` + 三项用户声明事实。
2. **reasoning 比例规则运行时不可触发**（字段恒缺）。截断规则是唯一真实可用的 L0 能力信号。
3. **成功请求无 provider requestId**，因此不能断言"重复计费"。
4. **`/mqg unlock` 默认不可用**（操作者身份不可验证）。这是故意的。
5. **门禁只在 DEGRADED 激活**；未降级时不介入任何调用。
6. `attemptId` 不持久化：历史只能靠 `llm/retry(-started)` + attempt 事件序列重建。
7. 不含 UI。规格冻结了这一点，所有输出都是文本/JSON。
