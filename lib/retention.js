/**
 * 有界保留（retention）：按年龄与容量裁剪三份 JSONL，保证长期运行不会无界增长。
 *
 * 安全不变量：
 * - hashKey/meta 与 store 版本记录永不删除；
 * - state.jsonl 只保留每路由最新快照；没有快照的路由保留其最新 transition 作为兜底；
 * - audit.jsonl 的预算记录（budget-*）使用更长的保留期（至少 40 天，覆盖完整自然月），
 *   且在容量选择中优先保留：预算正确性高于软容量上限；
 * - 以未换行结尾（尚未修复）或已发现中间损坏的文件不做重写，交给上层既有处理流程。
 */
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { errorClassOf, parseJsonlText } from "./state.js";
/** 一天的毫秒数。 */
export const DAY_MS = 24 * 60 * 60 * 1000;
/** 预算记录至少保留 40 天：跨月边界仍能重放当前月的预留/结算。 */
export const MIN_BUDGET_RETENTION_DAYS = 40;
const LOCK_WAIT_MS = 5000;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
function asRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value
        : undefined;
}
function timeOf(record) {
    const source = asRecord(record);
    const value = source?.t;
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function isBudgetRecord(record) {
    const kind = asRecord(record)?.kind;
    return typeof kind === 'string' && kind.startsWith('budget-');
}
function entryOf(index, record) {
    const line = JSON.stringify(record);
    return { index, record, line, bytes: Buffer.byteLength(line, 'utf8') + 1 };
}
function skippedReport(name, reason, bytesBefore, before = 0) {
    return {
        name,
        before,
        after: before,
        removed: 0,
        bytesBefore,
        bytesAfter: bytesBefore,
        changed: false,
        skipped: reason,
    };
}
async function readIfExists(file) {
    try {
        return await readFile(file, 'utf8');
    }
    catch (error) {
        if (errorClassOf(error) === 'ENOENT')
            return undefined;
        throw error;
    }
}
async function pruneFile(name, file, now, select) {
    try {
        await mkdir(dirname(file), { recursive: true, mode: DIR_MODE });
        return await withFileLock(file, async () => {
            const text = await readIfExists(file);
            if (text === undefined)
                return skippedReport(name, 'ENOENT', 0);
            const bytesBefore = Buffer.byteLength(text, 'utf8');
            if (text.length === 0) {
                return { name, before: 0, after: 0, removed: 0, bytesBefore, bytesAfter: 0, changed: false };
            }
            if (!text.endsWith('\n'))
                return skippedReport(name, 'INCOMPLETE_TAIL', bytesBefore);
            const parsed = parseJsonlText(text);
            const before = parsed.records.length;
            if (parsed.corruptAt !== undefined)
                return skippedReport(name, 'CORRUPT', bytesBefore, before);
            const decision = select(parsed.records, now);
            const kept = parsed.records.filter((_, index) => decision.indices.has(index));
            if (kept.length === before) {
                return {
                    name,
                    before,
                    after: before,
                    removed: 0,
                    bytesBefore,
                    bytesAfter: bytesBefore,
                    changed: false,
                    ...(decision.overCap === true ? { overCap: true } : {}),
                };
            }
            const body = kept.length === 0 ? '' : kept.map((record) => JSON.stringify(record)).join('\n') + '\n';
            await writeFileAtomic(file, body, { mode: FILE_MODE, dirMode: DIR_MODE });
            return {
                name,
                before,
                after: kept.length,
                removed: before - kept.length,
                bytesBefore,
                bytesAfter: Buffer.byteLength(body, 'utf8'),
                changed: true,
                ...(decision.overCap === true ? { overCap: true } : {}),
            };
        }, { waitMs: LOCK_WAIT_MS });
    }
    catch (error) {
        return skippedReport(name, `ERROR:${errorClassOf(error)}`, 0);
    }
}
function selectTelemetry(records, now, policy) {
    const cutoff = now - policy.retentionDays * DAY_MS;
    const eligible = [];
    for (let index = 0; index < records.length; index += 1) {
        const record = records[index];
        const t = timeOf(record);
        if (t !== undefined && t < cutoff)
            continue;
        eligible.push(entryOf(index, record));
    }
    const selected = new Set();
    let total = 0;
    for (let cursor = eligible.length - 1; cursor >= 0; cursor -= 1) {
        const entry = eligible[cursor];
        if (entry === undefined)
            continue;
        if (entry.bytes > policy.telemetryMaxBytes)
            continue;
        if (total + entry.bytes > policy.telemetryMaxBytes)
            break;
        selected.add(entry.index);
        total += entry.bytes;
    }
    return { indices: selected };
}
function selectAudit(records, now, policy) {
    const cutoff = now - policy.retentionDays * DAY_MS;
    const budgetCutoff = now - Math.max(policy.retentionDays, MIN_BUDGET_RETENTION_DAYS) * DAY_MS;
    const essential = [];
    const optional = [];
    for (let index = 0; index < records.length; index += 1) {
        const record = records[index];
        const t = timeOf(record);
        if (isBudgetRecord(record)) {
            if (t === undefined || t < budgetCutoff)
                continue;
            essential.push(entryOf(index, record));
            continue;
        }
        if (t !== undefined && t < cutoff)
            continue;
        optional.push(entryOf(index, record));
    }
    const selected = new Set();
    let essentialBytes = 0;
    for (const entry of essential) {
        selected.add(entry.index);
        essentialBytes += entry.bytes;
    }
    const overCap = essentialBytes > policy.auditMaxBytes;
    let remaining = Math.max(0, policy.auditMaxBytes - essentialBytes);
    for (let cursor = optional.length - 1; cursor >= 0; cursor -= 1) {
        const entry = optional[cursor];
        if (entry === undefined)
            continue;
        if (entry.bytes > remaining)
            break;
        selected.add(entry.index);
        remaining -= entry.bytes;
    }
    return overCap ? { indices: selected, overCap: true } : { indices: selected };
}
function selectState(records, now, policy) {
    const cutoff = now - policy.retentionDays * DAY_MS;
    const snapshots = new Map();
    const transitions = new Map();
    const extras = new Map();
    for (let index = 0; index < records.length; index += 1) {
        const record = records[index];
        const source = asRecord(record);
        if (source === undefined)
            continue;
        const kind = source.kind;
        const routeKey = typeof source.routeKey === 'string' && source.routeKey.length > 0 ? source.routeKey : undefined;
        if (kind === 'route-snapshot' && routeKey !== undefined) {
            snapshots.set(routeKey, entryOf(index, record));
            continue;
        }
        if (kind === 'transition' && routeKey !== undefined) {
            transitions.set(routeKey, entryOf(index, record));
            continue;
        }
        if (kind === 'meta' || kind === 'store') {
            extras.set(index, entryOf(index, record));
            continue;
        }
        if (kind === 'tail-repair')
            continue;
        // 未知/未来记录：只保留保留期内且带时间戳的条目；无时间戳的未知记录会无限滞留，直接丢弃。
        const t = timeOf(record);
        if (t !== undefined && t >= cutoff)
            extras.set(index, entryOf(index, record));
    }
    const selected = new Set();
    for (const entry of snapshots.values())
        selected.add(entry.index);
    for (const [routeKey, entry] of transitions) {
        if (!snapshots.has(routeKey))
            selected.add(entry.index);
    }
    for (const index of extras.keys())
        selected.add(index);
    return { indices: selected };
}
/** 执行一次有界保留维护。调用方在 audit.jsonl 变化后需重新加载账本快照。 */
export async function runRetention(storeDir, policy, now = Date.now()) {
    const started = Date.now();
    const telemetry = await pruneFile('telemetry.jsonl', join(storeDir, 'telemetry.jsonl'), now, (records) => selectTelemetry(records, now, policy));
    const audit = await pruneFile('audit.jsonl', join(storeDir, 'audit.jsonl'), now, (records) => selectAudit(records, now, policy));
    const state = await pruneFile('state.jsonl', join(storeDir, 'state.jsonl'), now, (records) => selectState(records, now, policy));
    return {
        t: now,
        durationMs: Date.now() - started,
        changed: telemetry.changed || audit.changed || state.changed,
        files: { telemetry, audit, state },
    };
}
