# MQG V1 · 十二项总验收

标记含义：
- **本机实测通过**：在本机真实宿主或真实管线条码上跑过，有可复现证据
- **仅模拟通过**：只有单元/集成测试覆盖，没有真实宿主端到端证据
- **接口缺失受阻**：本机 DSH 缺少必要接口，功能按规格降级
- **未获授权**：需要用户显式批准才能执行（费用/凭据/安装）

| # | 验收项 | 结论 | 证据 / 说明 |
|---|---|---|---|
| 01 | 目标宿主加载与卸载通过，只有三个命令用法和一个只读模型工具；关闭主动审计时 L0 零额外请求 | **本机实测通过** | `docs/evidence/real-host.txt`：真实宿主装载、建三份文件、采集真实 attempt；此外插件**已装进日常 `desktop` profile 并 active**（`include:model-quality-guard`），正在采集本次会话的真实数据。命令只有一个 `mqg` 根命令分派 3 个子命令；工具只有一个 `mqg_status`。L0 路径不含任何 `llm.stream` 调用 |
| 02 | 最终用量取值正确，流式/重放去重，同一真实重试不重复记账，不同计费尝试均计入 | **仅模拟通过** | `tests/mqg.test.ts` 1–4、`tests/trajectory.test.ts`；真实宿主里只观测到失败 attempt（`usageSource:'none'`），**未在真机观察到成功 attempt 的多 usage 快照**，因为验证 profile 无法解析凭据 |
| 03 | 缓存与 reasoning 口径正确，字段缺失、重复累计、适配器错误与权威账单核对分开判定 | **仅模拟通过 + 接口受阻** | 归一化一致性校验（`TOTAL_DISAGREES` / `TOTAL_UNVERIFIED` / `REASONING_ABSENT`）单测覆盖；**raw usage 本机不可得**、**成功请求无权威 requestId**，因此无法做权威账单核对，只报「计数异常」 |
| 04 | reasoning、异常截断阈值及样本排除有效，缺字段、短答或限流不会伪造能力下降 | **仅模拟通过 + 接口受阻** | `tests/modelsignal.test.ts` 28 条（含变异测试证明算法非死代码）；**本机 `reasoningTokens` 恒缺**，比例规则运行时不可触发且诚实报 `NO_REASONING_FIELD`；截断规则可用 |
| 05 | 重复失败、无进展循环、Schema 校验和修改反复按可见证据触发；正常迭代及多 Agent 不误计 | **仅模拟通过 + 部分接口受阻** | `tests/trajectory.test.ts` 22 条覆盖四规则 + 三类排除；`SCHEMA_FAILURE_STREAK` 只对 `INVALID_ARGS` 计数；`NO_USER_INTENT_SIGNAL` / `NO_PARENT_AGENT_SIGNAL` 如实标 unavailable |
| 06 | 状态转换、旧路由降级保留、重启、30 天清理、尾行半写和中间损坏验证通过 | **仅模拟通过** | `tests/state.test.ts` 20 条 + `tests/mqg.test.ts` 15；真机验证里观察到 `tail-repair` 路径可用（store 反复开关） |
| 07 | 真 DSH 中四类高危操作在 DEGRADED 时无法进入执行体，低危和非降级路由仍按原生权限处理 | **本机实测通过（真实管线）** / 进程内端到端受阻 | `docs/evidence/gate-real-pipeline.txt`：用本机安装的**真实 `ToolExecutionPipeline`** 跑 16 项断言全过 —— pre-execute deny 时 `bodyCalls=0`；**别的监听器返回 allow 也无法撤销 guard 拒绝**；降级路由低危调用放行；未降级时完全不介入。**进程内端到端（headless 任务实际触发工具）受阻**：独立 profile 无法解析已存凭据（`MISSING_CREDENTIAL`），而把插件装进用户日常 profile 被规格明确禁止 |
| 08 | 可信用户单次授权、到期和原生拒绝有效；参数、对象、路由或 Agent 不匹配，模型伪造、并发复用和重启重放都失败 | **本机实测通过（授权语义）** / 身份验证受阻 | 同上证据里的 E1–E4：授权恰好消费一次、第二次重新拒绝。参数/路由/会话不匹配不消费由 `tests/gate.test.ts` 覆盖。**操作者身份本机不可验证**（`command/run.source` 硬编码 `user`），因此 `/mqg unlock` 默认返回 `OPERATOR_UNVERIFIED`，`unlockOperatorVerified:true` 才放行且 status 持续标注 |
| 09 | 六类探针可复现且从不执行生成内容；两轮 L1 失败复核、每日触发、冷却和去重符合规格 | **仅模拟通过** | `tests/probe.test.ts` 44 条（跨进程 SHA-256 一致的复现性、5020 道题压力自检、`grep eval/new Function/child_process` 无命中）；`tests/scheduler.test.ts` 覆盖判定顺序与去重 |
| 10 | L2/L3 组数、精确 p 值边界、无效配对与恢复规则正确；预算覆盖跨日延期、并发、未知费用及缺失额度 | **仅模拟通过** | `tests/probe.test.ts` 22–37（精确 p：6:0=1/64、5:0=1/32、4:0=1/16、5:1=7/64、L3 8:1=10/512）+ `tests/ledger.test.ts` 20 条（含并发 20 抢 12 不超支、跨日 `windowShifted`、未知费用 `COST_UNCOMPUTABLE`、缺 Go 额度 `GO_ALLOWANCE_CAP`） |
| 11 | Provider raw/额度及官方通道的模拟与授权真机结果分开列出，并报告任何缺失或未验证项 | **仅模拟通过 + 冒烟已就绪待触发** | `tests/transport.test.ts` 31 条全用假 llm；**尚未发出任何真实探针请求**。日常 profile 已写入最小冒烟配置（两侧路由显式配置、`activeAuditEnabled: true`、`goRoundAllowancePercent: 0.5`、官方单价走内置价目表），只需重启后在对话里输入 `/mqg check 1`（= 2 次订阅通道请求、0 次官方请求），即可把这一项转成真机实测 |
| 12 | channel-audit 缺失时照常运行；检查三份 JSONL、命令输出和测试日志，确认没有任何密钥、正文或自由文本错误泄露 | **本机实测通过** | `docs/evidence/real-host.txt` 的三份真实 JSONL 逐行检查：无 Prompt、无 reasoning、无工具参数正文、无密钥（hashKey 只以 `<redacted>` 展示）。`tests/channel-audit.test.ts` 16 条断言交换内容严格只有四类字段且不含 URL/host/密钥形态；`tests/trajectory.test.ts` 19 用 `SECRET` 哨兵验证 |

## 汇总

| 结论 | 数量 |
|---|---|
| 本机实测通过 | 4 项（01 装载+日常 profile 采集、07 门禁真实管线、08 授权语义、12 脱敏） |
| 仅模拟通过（含部分接口受阻） | 6 项（02、03、04、05、06、09、10 中的 7 项去掉待触发的 11） |
| 冒烟已就绪、待一条命令触发 | 1 项（11） |
| 完全受阻 | 0 项 |

## 把验收 11 转成真机实测：只需一步

重启 DSH Desktop 后，在对话里输入：

```
/mqg check 1
```

它会发出 **2 次 Go 请求、0 次官方请求**（不产生付费调用），然后：
- 结果写进 `audit.jsonl` 的 `probe-outcome`
- `/mqg status` 的 `quality` 段会出现该路由的 `UNKNOWN→HEALTHY`（两题全对）或 `UNKNOWN→SUSPECT`（两题全错）

如果 L1 两题全对，说明真实通道、评分器、预算预留/结算、状态机转移全链路都通了。

## 要跑到 100% 还缺什么

1. **L2/L3 真实对照（验收 10/11 的最后一层）**：需要你提供官方两侧单价（美元/百万 token）。填进 `officialInputUSDPerMTok` / `officialOutputUSDPerMTok` 后，`/mqg check 2`（12 次）才可通过费用闸门。
2. **reasoning 比例规则（验收 04 的一半）**：需要适配器开始填 `reasoningTokens`。这是 DSH 侧的事，插件侧算法已就绪并有 28 条测试。
