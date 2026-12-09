// inject-ticket.mjs —— PreToolUse(Agent) hook
// 只处理 prompt 首行带 <!-- flow-ticket: <工单路径> --> 标记的子代理派发：把 spec 和工单全文注入 prompt，
// 并在 state.json 里记下这张工单的派发基线（起始 commit、当时的工作区改动、打回计数清零）。其他派发原样放行，不输出。
import path from 'node:path';
import {
    MARKER_RE,
    findProjectRoot,
    git,
    loadConfig,
    porcelain,
    readState,
    readStdin,
    readText,
    resolveTicket,
    writeState,
} from './lib.mjs';

const INJECTED = '<!-- flow-injected -->';
const MAX_CHARS = 48_000;

const input = await readStdin();
const toolInput = input.tool_input || {};
const prompt = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
const marker = MARKER_RE.exec(prompt);
if (!marker || prompt.includes(INJECTED)) process.exit(0);

const root = findProjectRoot(input.cwd);
const ticket = resolveTicket(root, loadConfig(root), marker[1]);
const body = ticket && readText(ticket.file);
if (!body) process.exit(0);

const specFile = path.join(ticket.featureDir, 'spec.md');
const spec = readText(specFile);
const rel = (p) => path.relative(root, p).replaceAll('\\', '/');
const clip = (text) => (text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n…（超长已截断，完整内容读原文件）` : text);

// 每次新派发都重新计数：打回发生在同一个子代理内部，不会再经过这里
const state = readState(ticket.featureDir) || { phase: 'implementing', tickets: {} };
state.tickets ||= {};
state.tickets[ticket.id] = {
    startCommit: state.tickets[ticket.id]?.startCommit || git(root, ['rev-parse', 'HEAD']),
    baseline: porcelain(root),
    attempts: 0,
    failed: false,
};
writeState(ticket.featureDir, state);

// 标记必须留在首行：SubagentStop 靠它从子代理 transcript 里认出工单子代理
const injected = [
    marker[0],
    INJECTED,
    `## Spec（${rel(specFile)}）\n\n${spec ? clip(spec) : '（spec.md 不存在）'}`,
    `## 工单（${rel(ticket.file)}）\n\n${clip(body)}`,
    '---',
    prompt.replace(marker[0], '').trimStart(),
].join('\n\n');

process.stdout.write(
    JSON.stringify({
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            permissionDecisionReason: 'flow：已为工单子代理注入 spec 和工单内容',
            updatedInput: { ...toolInput, prompt: injected },
        },
    }),
);
