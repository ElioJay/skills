// lib.mjs
// 用途：flow 插件各 hook 共用的配置读取、产物目录解析、feature/工单状态解析。
// 约定：
//   - 配置：~/.claude/flow.json 为用户级默认，<repo>/.claude/flow.json 逐项覆盖；都可以不存在。
//   - 产物：<repo>/<artifactsDir>/<slug>/spec.md 与 issues/NN-<slug>.md（Matt Pocock skills 的本地 tracker 布局）。
//   - 运行时状态：<repo>/<artifactsDir>/<slug>/state.json，由 <artifactsDir>/.gitignore 排除在版本管理之外。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({ artifactsDir: '.scratch', testCommand: null });
export const MAX_REJECTIONS = 3;
export const MARKER_RE = /<!--\s*flow-ticket:\s*(.+?)\s*-->/;

const PHASE_LABEL = {
    planning: '规划中（待闸口 1）',
    implementing: '实现中',
    reviewing: '审查中（待闸口 2）',
};

export async function readStdin() {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    try {
        return JSON.parse(raw || '{}');
    } catch {
        return {};
    }
}

export function readText(p) {
    try {
        return fs.readFileSync(p, 'utf8');
    } catch {
        return null;
    }
}

function readJson(p) {
    const text = readText(p);
    if (text === null) return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

export function findProjectRoot(start) {
    let dir = path.resolve(start || process.cwd());
    for (;;) {
        if (fs.existsSync(path.join(dir, '.git'))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return path.resolve(start || process.cwd());
        dir = parent;
    }
}

export function loadConfig(root, home = os.homedir()) {
    const user = readJson(path.join(home, '.claude', 'flow.json')) || {};
    const project = readJson(path.join(root, '.claude', 'flow.json')) || {};
    return { ...DEFAULT_CONFIG, ...user, ...project };
}

// 产物位置的唯一解析点。v1 只接受项目内的单层目录名；以后支持单独仓库时只改这里。
export function resolveArtifactsDir(root, config) {
    const name = typeof config.artifactsDir === 'string' ? config.artifactsDir.trim() : '';
    const valid = name && !/[\\/:]/.test(name) && name !== '.' && name !== '..';
    return path.join(root, valid ? name : DEFAULT_CONFIG.artifactsDir);
}

export function detectTestCommand(root) {
    const pkg = readJson(path.join(root, 'package.json'));
    const npmTest = pkg?.scripts?.test;
    if (npmTest && !/no test specified/.test(npmTest)) return 'npm test';
    if (fs.existsSync(path.join(root, 'pom.xml'))) return 'mvn -q test';
    if (['pyproject.toml', 'pytest.ini'].some((f) => fs.existsSync(path.join(root, f)))) return 'python -m pytest';
    if (fs.existsSync(path.join(root, 'go.mod'))) return 'go test ./...';
    return null;
}

// 兼容 Matt 模板的 "**Status:** ready-for-agent" 与 "Status: done" 两种写法
export function parseStatus(text) {
    const m = /^\s*(?:\*\*)?Status(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+?)\s*$/im.exec(text || '');
    return m ? m[1].replace(/[*`]/g, '').trim().toLowerCase() : null;
}

export function parseBlockedBy(text) {
    const m = /^\s*(?:\*\*)?Blocked by(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+?)\s*$/im.exec(text || '');
    if (!m || /^none/i.test(m[1])) return [];
    return [...m[1].matchAll(/\b(\d{2})\b/g)].map((x) => x[1]);
}

export function readTickets(featureDir) {
    const issuesDir = path.join(featureDir, 'issues');
    let files = [];
    try {
        files = fs.readdirSync(issuesDir).filter((f) => /^\d{2}-.+\.md$/.test(f)).sort();
    } catch {
        return [];
    }
    return files.map((file) => {
        const text = readText(path.join(issuesDir, file)) || '';
        const title = /^#\s+(.+)$/m.exec(text)?.[1].trim() || file;
        return { id: file.slice(0, 2), file, title, status: parseStatus(text), blockedBy: parseBlockedBy(text) };
    });
}

export function statePath(featureDir) {
    return path.join(featureDir, 'state.json');
}

export function readState(featureDir) {
    return readJson(statePath(featureDir));
}

export function writeState(featureDir, state) {
    fs.writeFileSync(statePath(featureDir), JSON.stringify(state, null, 2) + '\n');
}

export function listActiveFeatures(root, config = loadConfig(root)) {
    const artifacts = resolveArtifactsDir(root, config);
    let entries = [];
    try {
        entries = fs.readdirSync(artifacts, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
        return [];
    }
    const features = [];
    for (const entry of entries) {
        const dir = path.join(artifacts, entry.name);
        const state = readState(dir);
        if (!state || state.phase === 'done') continue;
        features.push({ slug: entry.name, dir, state, tickets: readTickets(dir) });
    }
    return features;
}

export function nextTicket(tickets) {
    const done = new Set(tickets.filter((t) => t.status === 'done').map((t) => t.id));
    return tickets.find((t) => t.status !== 'done' && t.status !== 'blocked' && t.blockedBy.every((b) => done.has(b))) || null;
}

export function describeFeature(feature) {
    const { slug, state, tickets } = feature;
    const phase = PHASE_LABEL[state.phase] || state.phase;
    const parts = [`${slug}`, phase];
    if (tickets.length) parts.push(`工单 ${tickets.filter((t) => t.status === 'done').length}/${tickets.length}`);

    const failed = Object.entries(state.tickets || {}).find(([, t]) => t.failed);
    let next;
    if (failed) next = `工单 ${failed[0]} 连续校验失败，等待你决定如何处理`;
    else if (state.phase === 'planning') next = '确认 spec、测试接缝和拆单（闸口 1）';
    else if (state.phase === 'reviewing') next = '查看审查报告并勾选要落地的改进（闸口 2）';
    else {
        const t = nextTicket(tickets);
        next = t ? `实现 ${t.file}` : '所有可做的工单已完成，进入整体审查';
    }
    return `${parts.join(' · ')} · 下一步：${next}`;
}

export function git(root, args) {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
}

export function porcelain(root) {
    const out = git(root, ['status', '--porcelain']);
    return out ? out.split('\n').filter(Boolean) : [];
}

// 工单路径来自 prompt 里的标记，只接受落在产物目录内的文件，避免被引去读写任意路径
export function resolveTicket(root, config, rel) {
    const artifacts = resolveArtifactsDir(root, config);
    const file = path.resolve(root, rel);
    if (!file.startsWith(artifacts + path.sep) || !/[\\/]issues[\\/]\d{2}-[^\\/]+\.md$/.test(file)) return null;
    const featureDir = path.dirname(path.dirname(file));
    return { file, featureDir, id: path.basename(file).slice(0, 2), slug: path.basename(featureDir) };
}
