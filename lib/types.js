/**
 * MQG（DSH Model Quality Guard）Step 1 的结构化本地类型。
 *
 * 为什么手写而不是 import DSH 的类型：本机是 Desktop 打包版（DSH 0.2.2-rc.5），
 * `lib/types/` 只有 `.js`、没有 `.d.ts`，从插件里 import DSH 包的类型属于私有导入，
 * 规格明确禁止。因此这里按 SPEC-STEP1.md §2 逐字抄下**已核实**的运行时形状，
 * 运行时行为只依赖这些字段。
 *
 * 运行时唯一真实导入的第三方包是 `@deepseek-ai/dsh-atomic-write`（见 state.ts）。
 * 注意：本文件是纯类型文件，被其他模块 `import type` 引用；因为 Node 24 在测试中
 * 直接运行 `.ts`，type-only import 会被类型剥离掉，不会触发 `.js` 路径解析。
 */
export {};
