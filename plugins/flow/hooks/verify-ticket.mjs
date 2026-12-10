// verify-ticket.mjs —— SubagentStop hook
// 只校验工单子代理（transcript 里带 flow-ticket 标记的那个），其他子代理直接放行。
// 完成标准：工单 Status 为 done；派发以来有新 commit；没有新增的未提交改动；测试命令通过。
// 不满足就打回（decision: block），打回满 MAX_REJECTIONS 次后不再打回，标记 failed 交给 /flow:ship 停下来问用户。
// 子代理还有没回报的后台任务（后台子代理、后台命令）时，这次停止只是在等它们，不校验、不计打回次数。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
    MARKER_RE,
    MAX_REJECTIONS,
    detectTestCommand,
    findProjectRoot,
    git,
    loadConfig,
    parseStatus,
    porcelain,
    readState,
    readStdin,
    readText,
    resolveTicket,
    statePath,
    writeState,
} from './lib.mjs';

const TEST_TIMEOUT_MS = 840_000;
// 后台任务的启动结果和完成通知都按 Claude Code 写进 transcript 的原文匹配；措辞变了要同步改这里。
const BACKGROUND_LAUNCH_RE = /Async agent launched successfully|Command running in background with ID/;
const REPORTED_TOOL_USE_RE = /<tool-use-id>([^<]+)<\/tool-use-id>/g;

function findMarker(transcript) {
    if (!transcript) return null;
    try {
        const fd = fs.openSync(transcript, 'r');
        const buf = Buffer.alloc(256 * 1024);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        return MARKER_RE.exec(buf.subarray(0, n).toString('utf8'))?.[1] ?? null;
    } catch {
        return null;
    }
}

function hasPendingBackgroundWork(transcript) {
    const launched = new Set();
    const reported = new Set();
    for (const line of (readText(transcript) || '').split('\n')) {
        if (line.includes('<task-notification>')) {
            for (const m of line.matchAll(REPORTED_TOOL_USE_RE)) reported.add(m[1]);
        }
        if (!BACKGROUND_LAUNCH_RE.test(line)) continue;
        let content;
        try {
            content = JSON.parse(line).message?.content;
        } catch {
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const item of content) {
            if (item?.type === 'tool_result' && BACKGROUND_LAUNCH_RE.test(JSON.stringify(item.content))) {
                launched.add(item.tool_use_id);
            }
        }
    }
    return [...launched].some((id) => !reported.has(id));
}

const input = await readStdin();
const marker = findMarker(input.agent_transcript_path);
if (!marker) process.exit(0);

const root = findProjectRoot(input.cwd);
const config = loadConfig(root);
const ticket = resolveTicket(root, config, marker);
if (!ticket) process.exit(0);
if (hasPendingBackgroundWork(input.agent_transcript_path)) process.exit(0);

const state = readState(ticket.featureDir) || { phase: 'implementing', tickets: {} };
state.tickets ||= {};
const entry = (state.tickets[ticket.id] ||= { attempts: 0 });
if (entry.failed) process.exit(0);

const problems = [];

const status = parseStatus(readText(ticket.file));
if (status !== 'done') problems.push(`工单 Status 是「${status ?? '缺失'}」，完成后要改为 done 并提交`);

if (entry.startCommit && git(root, ['rev-parse', 'HEAD']) === entry.startCommit) {
    problems.push('派发以来还没有任何新 commit');
}

const stateRel = path.relative(root, statePath(ticket.featureDir)).replaceAll('\\', '/');
const baseline = new Set(entry.baseline || []);
const dirty = porcelain(root).filter((line) => !baseline.has(line) && !line.endsWith(stateRel));
if (dirty.length) problems.push(`还有未提交的改动：${dirty.slice(0, 10).join('；')}`);

const testCommand = config.testCommand || detectTestCommand(root);
if (testCommand) {
    const r = spawnSync(testCommand, {
        cwd: root,
        shell: true,
        encoding: 'utf8',
        timeout: TEST_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
    });
    if (r.status !== 0) {
        const tail = `${r.stdout || ''}\n${r.stderr || ''}`.trim().split('\n').slice(-40).join('\n');
        problems.push(`测试命令 \`${testCommand}\` 未通过（退出码 ${r.status ?? r.signal ?? r.error?.code}）：\n${tail}`);
    }
}

if (!problems.length) {
    entry.passed = true;
    delete entry.lastFailure;
    writeState(ticket.featureDir, state);
    process.exit(0);
}

entry.lastFailure = problems.join('\n');
if ((entry.attempts || 0) >= MAX_REJECTIONS) {
    entry.failed = true;
    writeState(ticket.featureDir, state);
    process.exit(0);
}

entry.attempts = (entry.attempts || 0) + 1;
writeState(ticket.featureDir, state);
process.stdout.write(
    JSON.stringify({
        decision: 'block',
        reason: `flow 完成校验未通过（第 ${entry.attempts}/${MAX_REJECTIONS} 次打回），修复后再结束：\n- ${problems.join('\n- ')}`,
    }),
);
