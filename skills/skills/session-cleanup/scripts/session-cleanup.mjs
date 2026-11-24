// session-cleanup.mjs
// 用途：找出一次 agent 会话里下载或生成的文件（scan），列出本项目最近的会话（sessions），
//       把用户确认过的候选移到回收站或废纸篓（apply）。Windows 与 macOS 共用这一份脚本。
// 输入：
//   node session-cleanup.mjs scan --host <claude|codex|pi|dsh> [--session <ID>] [--cwd <目录>]
//   node session-cleanup.mjs sessions --host <claude|codex|pi|dsh> [--cwd <目录>] [--limit <N>]
//   node session-cleanup.mjs apply --plan <清单文件> --ids <编号，如 1,3,5-8>
//   会话 ID 缺省时依次取环境变量：claude=CLAUDE_CODE_SESSION_ID，codex=CODEX_THREAD_ID，
//   pi=PI_SESSION_ID（另读 PI_SESSION_FILE），dsh=DSH_SESSION_ID。
// 输出：scan 把完整清单写到 <系统临时目录>/session-cleanup/，stdout 输出 JSON 摘要（含清单路径）；
//       sessions 在 stdout 输出 JSON 数组；apply 在 stdout 输出逐项结果的 JSON。错误信息写 stderr。
// 退出码：0 成功；1 参数有误；2 找不到会话记录、记录读不了或 Node 版本不够；
//         3 回收站或废纸篓不可用，什么都没删；4 apply 部分完成（有跳过或失败的项）。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
// Windows 和 macOS 的默认文件系统都不区分大小写，路径比较统一转小写
const CASE_INSENSITIVE = IS_WIN || IS_MAC;
const HOME = os.homedir();
const TMP = os.tmpdir();
const PLAN_DIR = path.join(TMP, 'session-cleanup');
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 时间扫描和目录统计最多访问的条目数，防止误扫到巨大的目录树
const WALK_LIMIT = 200000;
// 会话开始时间的容差：宿主可能在写第一条记录前就建好了文件
const START_TOLERANCE_MS = 5000;
// 会话结束时间的容差：最后一条命令可能在记录写完后才把文件落盘
const END_TOLERANCE_MS = 120000;
const SESSION_ID_RE = /^[0-9A-Za-z_-]{8,64}$/;

class ExitError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

function fail(code, message) {
    throw new ExitError(code, message);
}

// ================================================================ 路径工具

function norm(p) {
    const resolved = path.resolve(p);
    return CASE_INSENSITIVE ? resolved.toLowerCase() : resolved;
}

function isInside(child, parent) {
    const c = norm(child);
    const p = norm(parent);
    if (c === p) return true;
    const withSep = p.endsWith(path.sep) ? p : p + path.sep;
    return c.startsWith(withSep);
}

function lstatSafe(p) {
    try {
        return fs.lstatSync(p);
    } catch {
        return null;
    }
}

function isLink(stat) {
    return stat.isSymbolicLink();
}

function envPath(name) {
    const value = process.env[name];
    return value ? path.resolve(value) : null;
}

// 绝不能进候选、也不能被合并进候选的目录树（目录本身和里面的一切）
function protectedTrees() {
    const trees = [
        envPath('CLAUDE_CONFIG_DIR') || path.join(HOME, '.claude'),
        path.join(HOME, '.claude.json'),
        envPath('CODEX_HOME') || path.join(HOME, '.codex'),
        path.join(HOME, '.pi'),
        envPath('PI_CODING_AGENT_DIR'),
        envPath('DSH_HOME') || path.join(HOME, '.dsh'),
        envPath('DSH_AGENTS_HOME') || path.join(HOME, '.agents'),
        SKILL_DIR,
        PLAN_DIR,
    ];
    if (IS_WIN) {
        for (const name of ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) trees.push(envPath(name));
    } else {
        trees.push('/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/opt', path.join(HOME, 'Library'));
    }
    return trees.filter(Boolean);
}

// 本身及其上级都不能进候选的目录（里面的东西可以）
function protectedRoots(cwd) {
    const roots = [HOME, TMP, cwd, path.join(HOME, 'Downloads'), path.join(HOME, 'Desktop'), path.join(HOME, 'Documents')];
    if (IS_WIN) roots.push(envPath('APPDATA'), envPath('LOCALAPPDATA'));
    return roots.filter(Boolean);
}

const CLAUDE_TMP = path.join(TMP, 'claude');

// Claude Code 的临时目录 <tmp>/claude/<项目哈希>/<会话ID>/ 里只有 scratchpad 归 agent 使用；
// 上面几层由多个会话共用，tasks、started 等由 Claude Code 自己管理，运行中的会话还占用着（整个移走会失败）
function isClaudeHarnessPath(p) {
    if (!isInside(p, CLAUDE_TMP)) return false;
    const parts = path.relative(CLAUDE_TMP, path.resolve(p)).split(path.sep);
    return parts.length <= 2 || parts[2].toLowerCase() !== 'scratchpad';
}

function makeGuard(cwd) {
    const trees = protectedTrees();
    const roots = protectedRoots(cwd);
    return {
        // 返回受保护的原因；不受保护时返回 null
        reason(p) {
            if (path.parse(path.resolve(p)).root === path.resolve(p)) return 'protected';
            if (trees.some((t) => isInside(p, t) || isInside(t, p))) return 'protected';
            if (roots.some((r) => isInside(r, p))) return 'protected';
            if (isClaudeHarnessPath(p)) return 'protected';
            return null;
        },
    };
}

// 把命令行里的路径记号展开成绝对路径：~、环境变量、Git Bash 的 /c/...、/tmp/...
function expandToken(token, cwd) {
    let t = token.trim().replace(/^['"]|['"]$/g, '');
    if (!t) return null;
    t = t.replace(/^~(?=$|[\\/])/, HOME);
    t = t.replace(/\$env:([A-Za-z_][A-Za-z0-9_()]*)/gi, (m, name) => process.env[name] ?? m);
    t = t.replace(/\$\{env:([^}]+)\}/gi, (m, name) => process.env[name] ?? m);
    t = t.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (m, name) => process.env[name] ?? m);
    t = t.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, name) => {
        if (name === 'TMPDIR' || name === 'TEMP' || name === 'TMP') return process.env[name] ?? TMP;
        if (name === 'HOME') return HOME;
        return process.env[name] ?? m;
    });
    if (/[$%*?<>|]/.test(t)) return null;
    if (IS_WIN) {
        const drive = t.match(/^\/([a-zA-Z])(\/.*)?$/);
        if (drive) t = `${drive[1].toUpperCase()}:${drive[2] || '/'}`;
        else if (/^\/tmp(\/|$)/.test(t)) t = path.join(TMP, t.slice(4));
        else if (t.startsWith('/')) return null;
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(t)) return null;
    return path.resolve(cwd, t);
}

// ================================================================ 从命令和输出里提取路径

function tokenize(command) {
    const tokens = [];
    let current = '';
    let quote = null;
    let redirect = false;
    const push = () => {
        if (current) tokens.push({ text: current, redirect });
        current = '';
        redirect = false;
    };
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote) {
            if (ch === quote) quote = null;
            else current += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (/\s/.test(ch) || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
            const wasRedirect = redirect && !current;
            push();
            redirect = wasRedirect;
            continue;
        }
        if (ch === '>') {
            push();
            while (command[i + 1] === '>') i++;
            redirect = true;
            continue;
        }
        current += ch;
    }
    push();
    return tokens;
}

const URL_RE = /^https?:\/\/[^\s'"]+$/i;

function urlBasename(url, stripGit) {
    try {
        const parts = new URL(url).pathname.split('/').filter(Boolean);
        let name = decodeURIComponent(parts.at(-1) || '');
        if (stripGit) name = name.replace(/\.git$/i, '');
        return /^[^\\/:*?"<>|]+$/.test(name) ? name : null;
    } catch {
        return null;
    }
}

// 从一条 shell 命令里找出可能被写出的路径：显式路径、--opt=值、重定向目标、URL 推出的默认文件名
function commandPaths(command, cwd) {
    const found = new Set();
    const tokens = tokenize(command);
    // git clone <url> 不带目录时，目标是去掉 .git 的仓库名
    const isGitClone = /\bgit\s+clone\b/i.test(command);
    for (const { text, redirect } of tokens) {
        let value = text;
        if (/^-{1,2}[A-Za-z][\w-]*=/.test(value)) value = value.slice(value.indexOf('=') + 1);
        else if (value.startsWith('-')) continue;
        if (URL_RE.test(value)) {
            const name = urlBasename(value, isGitClone);
            if (name) found.add(path.resolve(cwd, name));
            continue;
        }
        const looksLikePath = redirect || /[\\/]/.test(value) || /\.[A-Za-z0-9]{1,8}$/.test(value) || /^~/.test(value);
        if (!looksLikePath || value === '.' || value === '..' || /^\d/.test(value) && !/[\\/]/.test(value)) continue;
        if (/^\/dev\//.test(value) || /^(nul|con)$/i.test(value)) continue;
        const resolved = expandToken(value, cwd);
        if (resolved) found.add(resolved);
    }
    return [...found];
}

const WIN_ABS_RE = /[A-Za-z]:[\\/][^\s"'<>|*?\r\n`]+/g;
const POSIX_ABS_RE = /(?<![\w.:/-])\/(?:tmp|var|private|Users|home|opt|[a-z])\/[^\s"'<>|*?\r\n`]+/g;

// 命令输出里的绝对路径（比如 mktemp 打印的目录）
function outputPaths(text, cwd) {
    if (!text) return [];
    const sample = text.length > 20000 ? text.slice(0, 20000) : text;
    const found = new Set();
    for (const re of [WIN_ABS_RE, POSIX_ABS_RE]) {
        for (const match of sample.matchAll(re)) {
            const raw = match[0].replace(/[),.;:'"\]}>]+$/, '');
            const resolved = expandToken(raw, cwd);
            if (resolved) found.add(resolved);
        }
    }
    return [...found];
}

// apply_patch 补丁里新增的文件
function patchAddedFiles(patchText, cwd) {
    const out = [];
    for (const match of String(patchText || '').matchAll(/^\*\*\* Add File:\s*(.+)$/gm)) {
        out.push(path.resolve(cwd, match[1].trim()));
    }
    return out;
}

function patchTouchedFiles(patchText, cwd) {
    const out = [];
    for (const match of String(patchText || '').matchAll(/^\*\*\* (?:Update|Delete) File:\s*(.+)$/gm)) {
        out.push(path.resolve(cwd, match[1].trim()));
    }
    return out;
}

// ================================================================ 打码（evidence 会展示给用户）

function redact(text) {
    return String(text)
        .replace(/(authorization:\s*)(bearer\s+)?[^\s'"]+/gi, '$1***')
        .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
        .replace(/((?:api[_-]?key|token|secret|password|passwd|pwd)\s*[=:]\s*)[^\s'"&]+/gi, '$1***')
        .replace(/\b(?:sk|ghp|gho|github_pat|xox[abp])[-_][A-Za-z0-9_-]{10,}/g, '***');
}

function snippet(text, max = 160) {
    const oneLine = redact(String(text)).replace(/\s+/g, ' ').trim();
    return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

// ================================================================ 读会话记录

function readJsonLines(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        fail(2, `读不了会话记录 ${file}：${error.message}`);
    }
    const records = [];
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
            records.push(JSON.parse(line));
        } catch {
            // 宿主可能正在写最后一行，读到半行时跳过
        }
    }
    return records;
}

function toMs(value) {
    if (value === undefined || value === null || value === '') return NaN;
    if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
    return Date.parse(value);
}

function findFiles(root, predicate, maxDepth = 6) {
    const out = [];
    const walk = (dir, depth) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (depth < maxDepth) walk(full, depth + 1);
            } else if (entry.isFile() && predicate(entry.name, full)) {
                out.push(full);
            }
        }
    };
    walk(root, 0);
    return out;
}

function sessionIdFrom(args, envName) {
    const id = args.session || process.env[envName] || '';
    if (!id) fail(2, `拿不到当前会话 ID：请传 --session，或在对应宿主里运行（环境变量 ${envName}）`);
    if (!SESSION_ID_RE.test(id)) fail(1, `会话 ID 格式不对：${id}`);
    return id;
}

function safeReaddir(dir) {
    try {
        return fs.readdirSync(dir);
    } catch {
        return [];
    }
}

function parseLines(text) {
    const records = [];
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
            records.push(JSON.parse(line));
        } catch {
            // 半行或损坏的行跳过
        }
    }
    return records;
}

// 读文件开头一段（会话列表只需要元数据和第一条消息），最后半行丢掉
function readHead(file, bytes = 1024 * 1024) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        const buffer = Buffer.alloc(bytes);
        const read = fs.readSync(fd, buffer, 0, bytes, 0);
        const text = buffer.subarray(0, read).toString('utf8');
        return parseLines(read === bytes ? text.slice(0, text.lastIndexOf('\n') + 1) : text);
    } catch {
        return [];
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

// 读第一行，不管它有多长（Codex 的 session_meta 内嵌了整段系统指令）
function readFirstLine(file, maxBytes = 32 * 1024 * 1024) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        const chunks = [];
        const chunk = Buffer.alloc(256 * 1024);
        let total = 0;
        for (;;) {
            const read = fs.readSync(fd, chunk, 0, chunk.length, total);
            if (read === 0) break;
            const newline = chunk.subarray(0, read).indexOf(0x0a);
            if (newline >= 0) {
                chunks.push(Buffer.from(chunk.subarray(0, newline)));
                break;
            }
            chunks.push(Buffer.from(chunk.subarray(0, read)));
            total += read;
            if (total > maxBytes) return null;
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        return null;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function ensureZstd() {
    if (typeof zlib.zstdDecompressSync !== 'function') fail(2, `当前 Node ${process.version} 不支持 zstd，解压会话记录需要 22.15 或更新版本`);
}

const ZSTD_MAGIC = 0xfd2fb528;

// 与 chat-sync 的 read-dsh-session.mjs 相同：按帧头和块头切出完整的 zstd 帧，宿主正在写的残缺尾帧丢掉。
// 各技能独立安装，所以复制而不引用。
function completeFrames(buffer, limit = Infinity) {
    const frames = [];
    let offset = 0;
    while (offset < buffer.length && frames.length < limit) {
        const start = offset;
        if (buffer.length - offset < 5) break;
        if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`第 ${offset} 字节处不是 zstd 帧`);
        offset += 4;
        const descriptor = buffer.readUInt8(offset);
        offset += 1;
        const contentSizeFlag = descriptor >>> 6;
        const singleSegment = (descriptor & 32) !== 0;
        const checksum = (descriptor & 4) !== 0;
        const dictionaryFlag = descriptor & 3;
        const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
        const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
        offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
        let complete = false;
        while (offset + 3 <= buffer.length) {
            const blockHeader = buffer.readUIntLE(offset, 3);
            offset += 3;
            const blockType = (blockHeader >>> 1) & 3;
            if (blockType === 3) throw new Error(`第 ${offset - 3} 字节处的 zstd 块类型无效`);
            offset += blockType === 1 ? 1 : blockHeader >>> 3;
            if (offset > buffer.length) break;
            if (blockHeader & 1) {
                complete = true;
                break;
            }
        }
        if (complete && checksum) offset += 4;
        if (!complete || offset > buffer.length) break;
        frames.push(buffer.subarray(start, offset));
    }
    return frames;
}

// 读会话记录：.zst / .zstd 先解压。maxFrames 只解开头几帧，用来快速读元数据
function readRecords(file, { maxFrames = Infinity } = {}) {
    if (!/\.zstd?$/i.test(file)) return readJsonLines(file);
    ensureZstd();
    let buffer;
    try {
        buffer = fs.readFileSync(file);
    } catch (error) {
        fail(2, `读不了会话记录 ${file}：${error.message}`);
    }
    try {
        const frames = completeFrames(buffer, maxFrames);
        return parseLines(Buffer.concat(frames.map((frame) => zlib.zstdDecompressSync(frame))).toString('utf8'));
    } catch (error) {
        fail(2, `解不开会话记录 ${file}：${error.message}`);
    }
}

// 列会话时单个记录读不了不影响其他会话
function tryRead(fn) {
    try {
        return fn();
    } catch (error) {
        // Node 版本不够是整体问题，要报出来；单个记录损坏只跳过它
        if (error instanceof ExitError && error.message.includes('不支持 zstd')) throw error;
        return null;
    }
}

function textOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : c?.text || '')).filter(Boolean).join('\n');
    return '';
}

function parseJsonArg(value) {
    if (value && typeof value === 'object') return value;
    try {
        return JSON.parse(value) || {};
    } catch {
        return {};
    }
}

function minTimestamp(values) {
    let min = Infinity;
    for (const v of values) if (Number.isFinite(v) && v < min) min = v;
    return min;
}

function fromFileUri(uri) {
    try {
        return uri.startsWith('file:') ? fileURLToPath(uri) : uri;
    } catch {
        return null;
    }
}

function resolveAt(cwd, p) {
    return typeof p === 'string' && p ? path.resolve(cwd || '.', p) : null;
}

// ================================================================ 宿主适配：四种会话记录统一成事件
// 事件：{ kind: 'shell'|'write'|'edit'|'read', tool, ts, cwd, paths, command, output, created, ok }
// created：写工具明确说是新建（true）还是更新已有文件（false），不知道时不填。
// ok：只对读、写、编辑有意义；命令即使失败也可能已经写出了文件，所以不填。

function claudeEvents(records, fallbackCwd) {
    const results = new Map();
    for (const r of records) {
        if (r.type !== 'user' || !Array.isArray(r.message?.content)) continue;
        for (const block of r.message.content) if (block?.type === 'tool_result') results.set(block.tool_use_id, { block, structured: r.toolUseResult });
    }
    const events = [];
    for (const r of records) {
        if (r.type !== 'assistant' || !Array.isArray(r.message?.content)) continue;
        const cwd = r.cwd || fallbackCwd;
        const ts = toMs(r.timestamp);
        for (const block of r.message.content) {
            if (block?.type !== 'tool_use') continue;
            const input = block.input || {};
            const res = results.get(block.id);
            const ok = res ? !res.block.is_error : undefined;
            const structured = res?.structured && typeof res.structured === 'object' && !Array.isArray(res.structured) ? res.structured : null;
            const target = resolveAt(cwd, input.file_path || input.notebook_path);
            const name = block.name;
            if (name === 'Bash' || name === 'PowerShell') {
                const output = structured && 'stdout' in structured ? `${structured.stdout || ''}\n${structured.stderr || ''}` : textOf(res?.block.content);
                if (input.command) events.push({ kind: 'shell', tool: name, ts, cwd, command: input.command, output });
            } else if (name === 'Write' && target) {
                const created = structured?.type === 'create' ? true : structured?.type === 'update' ? false : undefined;
                events.push({ kind: 'write', tool: name, ts, cwd, paths: [target], created, ok });
            } else if ((name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') && target) {
                events.push({ kind: 'edit', tool: name, ts, cwd, paths: [target], ok });
            } else if (name === 'Read' && target) {
                events.push({ kind: 'read', tool: name, ts, cwd, paths: [target], ok });
            } else if (name.startsWith('mcp__') && typeof input.filename === 'string') {
                events.push({ kind: 'write', tool: name, ts, cwd, paths: [resolveAt(cwd, input.filename)], ok });
            }
        }
    }
    return events;
}

function claudePreview(records) {
    for (const r of records) {
        if (r.type !== 'user' || r.isMeta || r.isSidechain) continue;
        const text = textOf(r.message?.content).trim();
        if (!text) continue;
        const command = text.match(/<command-name>([^<]*)<\/command-name>/);
        if (command) {
            const commandArgs = text.match(/<command-args>([^<]*)<\/command-args>/);
            return `${command[1].trim()} ${commandArgs ? commandArgs[1].trim() : ''}`.trim();
        }
        if (!text.startsWith('<')) return text;
    }
    return '';
}

const claude = {
    projectsDir() {
        return path.join(envPath('CLAUDE_CONFIG_DIR') || path.join(HOME, '.claude'), 'projects');
    },
    load(args) {
        const id = sessionIdFrom(args, 'CLAUDE_CODE_SESSION_ID');
        const projects = this.projectsDir();
        const main = safeReaddir(projects)
            .map((dir) => path.join(projects, dir, `${id}.jsonl`))
            .find((f) => lstatSafe(f)?.isFile());
        if (!main) fail(2, `在 ${projects} 下找不到会话记录 ${id}.jsonl`);
        const records = readJsonLines(main);
        const start = minTimestamp(records.map((r) => toMs(r.timestamp)));
        if (!Number.isFinite(start)) fail(2, `会话记录 ${main} 里没有时间戳`);
        const cwd = records.find((r) => typeof r.cwd === 'string')?.cwd;
        // 子代理的写文件记录只在它自己的记录里
        const subDir = path.join(path.dirname(main), id, 'subagents');
        const subs = safeReaddir(subDir)
            .filter((n) => /^agent-.*\.jsonl$/.test(n))
            .map((n) => path.join(subDir, n));
        const events = [...claudeEvents(records, cwd), ...subs.flatMap((f) => claudeEvents(readJsonLines(f), cwd))];
        return { sessionId: id, cwd, start, transcripts: [main, ...subs], events };
    },
    list(cwd) {
        const projects = this.projectsDir();
        // 项目目录名是工作目录里所有非字母数字字符换成 -；盘符大小写不固定，所以忽略大小写比较
        const slug = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
        const out = [];
        for (const dir of safeReaddir(projects)) {
            if (dir.toLowerCase() !== slug) continue;
            for (const name of safeReaddir(path.join(projects, dir))) {
                if (!name.endsWith('.jsonl')) continue;
                const file = path.join(projects, dir, name);
                const head = readHead(file);
                out.push({
                    id: name.slice(0, -'.jsonl'.length),
                    cwd: head.find((r) => typeof r.cwd === 'string')?.cwd,
                    start: head.map((r) => toMs(r.timestamp)).find(Number.isFinite),
                    last: lstatSafe(file)?.mtimeMs,
                    preview: claudePreview(head),
                });
            }
        }
        return out;
    },
};

function codexCommand(command) {
    if (!Array.isArray(command)) return String(command || '');
    // [shell, -Command/-c/-lc, 脚本] 取脚本本身，其余情况把参数拼回去
    if (command.length >= 3 && /^-(c|lc|command|encodedcommand)$/i.test(command.at(-2))) return String(command.at(-1));
    return command.join(' ');
}

function codexEvents(records, fallbackCwd) {
    const outputs = new Map();
    for (const r of records) {
        if (r.type === 'response_item' && /_call_output$/.test(r.payload?.type || '')) outputs.set(r.payload.call_id, textOf(r.payload.output));
    }
    const events = [];
    let cwd = fallbackCwd;
    for (const r of records) {
        const p = r.payload || {};
        const ts = toMs(r.timestamp);
        if (r.type === 'turn_context' && p.cwd) cwd = p.cwd;
        // item_completed 也记录了 exec 代码模式里间接发起的命令和改动，是最全的来源
        if (r.type === 'event_msg' && p.type === 'item_completed' && p.item) {
            const item = p.item;
            if (item.type === 'CommandExecution') {
                const command = codexCommand(item.command);
                const itemCwd = (item.cwd && fromFileUri(item.cwd)) || cwd;
                if (command) events.push({ kind: 'shell', tool: 'exec_command', ts, cwd: itemCwd, command, output: item.aggregated_output || '' });
            } else if (item.type === 'FileChange' && item.changes && typeof item.changes === 'object') {
                const ok = item.status !== 'failed';
                for (const [file, change] of Object.entries(item.changes)) {
                    const target = resolveAt(cwd, file);
                    if (change?.type === 'add') events.push({ kind: 'write', tool: 'apply_patch', ts, cwd, paths: [target], created: true, ok });
                    else if (change?.type === 'update') {
                        events.push({ kind: 'edit', tool: 'apply_patch', ts, cwd, paths: [target], ok });
                        if (change.move_path) events.push({ kind: 'write', tool: 'apply_patch', ts, cwd, paths: [resolveAt(cwd, change.move_path)], ok });
                    }
                }
            } else if (item.type === 'McpToolCall' && typeof item.arguments?.filename === 'string') {
                events.push({ kind: 'write', tool: `${item.server}/${item.tool}`, ts, cwd, paths: [resolveAt(cwd, item.arguments.filename)] });
            }
            continue;
        }
        if (r.type !== 'response_item') continue;
        if (p.type === 'function_call' && /^(exec_command|shell|shell_command|local_shell)$/.test(p.name)) {
            const a = parseJsonArg(p.arguments);
            const command = a.cmd || codexCommand(a.command);
            const callCwd = a.workdir ? resolveAt(cwd, a.workdir) : cwd;
            if (command) events.push({ kind: 'shell', tool: p.name, ts, cwd: callCwd, command, output: outputs.get(p.call_id) || '' });
        } else if (p.type === 'custom_tool_call' && p.name === 'apply_patch') {
            for (const f of patchAddedFiles(p.input, cwd)) events.push({ kind: 'write', tool: 'apply_patch', ts, cwd, paths: [f], created: true });
            for (const f of patchTouchedFiles(p.input, cwd)) events.push({ kind: 'edit', tool: 'apply_patch', ts, cwd, paths: [f] });
        }
    }
    return events;
}

const codex = {
    home() {
        return envPath('CODEX_HOME') || path.join(HOME, '.codex');
    },
    files() {
        return ['sessions', 'archived_sessions'].flatMap((d) => findFiles(path.join(this.home(), d), (n) => /^rollout-.*\.jsonl(\.zst)?$/i.test(n)));
    },
    // rollout-<时间>-<线程ID>[_<续页ID>].jsonl[.zst]
    threadOf(file) {
        const m = path.basename(file).match(/-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[^.]+)?\.jsonl(?:\.zst)?$/i);
        return m ? m[1].toLowerCase() : null;
    },
    meta(file) {
        const first = /\.zst$/i.test(file) ? readRecords(file, { maxFrames: 1 })[0] : readFirstLine(file);
        return first?.type === 'session_meta' ? first.payload : null;
    },
    parentOf(meta) {
        const parent = meta?.parent_thread_id || meta?.source?.subagent?.thread_spawn?.parent_thread_id;
        return parent ? String(parent).toLowerCase() : null;
    },
    load(args) {
        const id = sessionIdFrom(args, 'CODEX_THREAD_ID').toLowerCase();
        const all = this.files();
        // 一个线程可能分成基础文件和若干续页；回滚掉的调用也可能已经写出了文件，所以全部读入
        const mine = all.filter((f) => this.threadOf(f) === id);
        if (!mine.length) fail(2, `在 ${path.join(this.home(), 'sessions')} 下找不到线程 ${id} 的记录`);
        const records = mine.flatMap((f) => readRecords(f));
        const metas = records.filter((r) => r.type === 'session_meta').map((r) => r.payload);
        const meta = metas.find((m) => String(m?.id).toLowerCase() === id) || metas[0];
        const start = toMs(meta?.timestamp) || minTimestamp(records.map((r) => toMs(r.timestamp)));
        if (!Number.isFinite(start)) fail(2, `线程 ${id} 的记录里没有开始时间`);
        const cwd = meta?.cwd;
        // 子线程（spawn 的子代理、guardian 审查）是单独的 rollout，按 parent_thread_id 逐层找
        const known = new Set([id]);
        const children = [];
        const pool = all.filter((f) => !mine.includes(f) && (lstatSafe(f)?.mtimeMs ?? 0) >= start - START_TOLERANCE_MS);
        const metaCache = new Map();
        for (let grew = true; grew; ) {
            grew = false;
            for (const f of pool) {
                if (children.includes(f)) continue;
                if (!metaCache.has(f)) metaCache.set(f, tryRead(() => this.meta(f)));
                const m = metaCache.get(f);
                if (m && known.has(this.parentOf(m))) {
                    children.push(f);
                    known.add(String(m.id).toLowerCase());
                    grew = true;
                }
            }
        }
        const events = [...codexEvents(records, cwd), ...children.flatMap((f) => codexEvents(readRecords(f), cwd))];
        return { sessionId: id, cwd, start, transcripts: [...mine, ...children], events };
    },
    list() {
        const names = new Map();
        for (const r of tryRead(() => readJsonLines(path.join(this.home(), 'session_index.jsonl'))) || []) {
            if (r?.id) names.set(String(r.id).toLowerCase(), r.thread_name || '');
        }
        const threads = new Map();
        for (const f of this.files()) {
            const meta = tryRead(() => this.meta(f));
            if (!meta || this.parentOf(meta) || (meta.thread_source && meta.thread_source !== 'user')) continue;
            const id = String(meta.id).toLowerCase();
            const last = lstatSafe(f)?.mtimeMs ?? 0;
            const prev = threads.get(id);
            if (!prev) threads.set(id, { id, cwd: meta.cwd, start: toMs(meta.timestamp), last, preview: names.get(id) || '' });
            else prev.last = Math.max(prev.last, last);
        }
        return [...threads.values()];
    },
};

function piEvents(records, cwd) {
    const results = new Map();
    for (const r of records) if (r.type === 'message' && r.message?.role === 'toolResult') results.set(r.message.toolCallId, r.message);
    const events = [];
    const push = (name, a, ts, result) => {
        const ok = result ? !result.isError : undefined;
        const target = resolveAt(cwd, a.path || a.file_path);
        if (name === 'bash') {
            // 格式不对的调用会把参数再包一层 arguments
            const command = a.command || a.arguments?.command;
            if (command) events.push({ kind: 'shell', tool: name, ts, cwd, command, output: textOf(result?.content) });
        } else if ((name === 'write' || name === 'edit' || name === 'read') && target) {
            events.push({ kind: name, tool: name, ts, cwd, paths: [target], ok });
        }
    };
    // 不按分支筛：用 /tree 离开的分支里执行过的命令，写出的文件同样还在磁盘上
    for (const r of records) {
        if (r.type !== 'message' || r.message?.role !== 'assistant' || !Array.isArray(r.message.content)) continue;
        const ts = toMs(r.timestamp);
        for (const block of r.message.content) {
            if (block?.type !== 'toolCall') continue;
            const result = results.get(block.id);
            if (block.name === 'codemode') {
                const nested = result?.details?.nestedCalls?.calls || result?.details?.calls || [];
                for (const call of nested) {
                    push(call.name, call.arguments || parseJsonArg(call.args), ts, { isError: /error|fail/i.test(call.status || ''), content: '' });
                }
                continue;
            }
            push(block.name, block.arguments || {}, ts, result);
        }
    }
    return events;
}

const pi = {
    sessionsDir() {
        return path.join(envPath('PI_CODING_AGENT_DIR') || path.join(HOME, '.pi', 'agent'), 'sessions');
    },
    load(args) {
        const id = sessionIdFrom(args, 'PI_SESSION_ID');
        const envFile = process.env.PI_SESSION_FILE;
        let file = envFile && id === process.env.PI_SESSION_ID && lstatSafe(envFile)?.isFile() ? path.resolve(envFile) : null;
        if (!file) file = findFiles(this.sessionsDir(), (n) => n.endsWith(`_${id}.jsonl`), 2)[0];
        if (!file) fail(2, `在 ${this.sessionsDir()} 下找不到会话 ${id} 的记录`);
        const records = readJsonLines(file);
        const header = records[0];
        if (header?.type !== 'session') fail(2, `${file} 不是 pi 的会话记录`);
        const warnings = header.version === 3 ? [] : [`pi 会话记录是第 ${header.version} 版，脚本按第 3 版解析，可能有遗漏`];
        const start = toMs(header.timestamp);
        if (!Number.isFinite(start)) fail(2, `${file} 的头部没有开始时间`);
        return { sessionId: id, cwd: header.cwd, start, transcripts: [file], events: piEvents(records, header.cwd), warnings };
    },
    list() {
        const out = [];
        for (const file of findFiles(this.sessionsDir(), (n) => n.endsWith('.jsonl'), 2)) {
            const head = readHead(file);
            const header = head[0];
            if (header?.type !== 'session') continue;
            const user = head.find((r) => r.type === 'message' && r.message?.role === 'user');
            out.push({ id: header.id, cwd: header.cwd, start: toMs(header.timestamp), last: lstatSafe(file)?.mtimeMs, preview: textOf(user?.message?.content) });
        }
        return out;
    },
};

function dshEvents(records, cwd) {
    const results = new Map();
    for (const r of records) if (r.type === 'tool/result' && r.data?.message?.toolCallId) results.set(r.data.message.toolCallId, r.data);
    const events = [];
    // 只看 tool/call；assistant/message 里重复记了一遍调用，不再计入
    for (const r of records) {
        if (r.type !== 'tool/call' || !r.data?.name) continue;
        const { callId, name } = r.data;
        const a = parseJsonArg(r.data.arguments);
        const res = results.get(callId);
        const ok = res ? !res.message?.isError : undefined;
        const ts = toMs(r.time);
        if (name === 'pwsh' || name === 'bash') {
            const callCwd = res?.meta?.cwd || (a.workdir ? resolveAt(cwd, a.workdir) : cwd);
            if (a.command) events.push({ kind: 'shell', tool: name, ts, cwd: callCwd, command: a.command, output: textOf(res?.message?.content) });
        } else if (name === 'write') {
            const target = resolveAt(cwd, res?.meta?.path || a.file_path);
            const op = res?.meta?.operation;
            if (target) events.push({ kind: 'write', tool: name, ts, cwd, paths: [target], created: op === 'create' ? true : op === 'update' ? false : undefined, ok });
        } else if (name === 'edit' || name === 'read') {
            const target = resolveAt(cwd, res?.meta?.path || a.file_path || a.path);
            if (target) events.push({ kind: name, tool: name, ts, cwd, paths: [target], ok });
        } else if (name.startsWith('mcp__') && typeof a.filename === 'string') {
            events.push({ kind: 'write', tool: name, ts, cwd, paths: [resolveAt(cwd, a.filename)], ok });
        }
    }
    return events;
}

const dsh = {
    sessionsDir() {
        return path.join(envPath('DSH_HOME') || path.join(HOME, '.dsh'), 'sessions');
    },
    // 会话目录里可能有多代记录（session.jsonl、session.vN.jsonl[.zstd]），取最新一代
    sessionFile(dir) {
        const generation = (n) => Number(n.match(/\.v(\d+)\./)?.[1] || 0);
        const name = safeReaddir(dir)
            .filter((n) => /^session(\.v\d+)?\.jsonl(\.zstd)?$/.test(n))
            .sort((a, b) => generation(b) - generation(a))[0];
        return name ? path.join(dir, name) : null;
    },
    header(file) {
        const first = readRecords(file, { maxFrames: 1 })[0];
        return first?.type === 'session' ? first : null;
    },
    load(args) {
        const id = sessionIdFrom(args, 'DSH_SESSION_ID');
        const root = this.sessionsDir();
        const projectDir = safeReaddir(root)
            .map((p) => path.join(root, p))
            .find((p) => lstatSafe(path.join(p, id))?.isDirectory());
        if (!projectDir) fail(2, `在 ${root} 下找不到会话 ${id}`);
        const file = this.sessionFile(path.join(projectDir, id));
        if (!file) fail(2, `会话目录 ${path.join(projectDir, id)} 里没有会话记录`);
        const records = readRecords(file);
        const header = records[0];
        if (header?.type !== 'session') fail(2, `${file} 不是 DeepSeek Harness 的会话记录`);
        const warnings = header.version === 4 ? [] : [`DeepSeek Harness 会话记录是第 ${header.version} 版，脚本按第 4 版解析，可能有遗漏`];
        const start = toMs(header.createdAt);
        if (!Number.isFinite(start)) fail(2, `${file} 的头部没有开始时间`);
        // 子代理是同一项目目录下的独立会话，头部的 parentSession 指向父会话
        const known = new Set([id]);
        const children = [];
        const pool = safeReaddir(projectDir)
            .filter((n) => n !== id)
            .map((n) => this.sessionFile(path.join(projectDir, n)))
            .filter((f) => f && (lstatSafe(f)?.mtimeMs ?? 0) >= start - START_TOLERANCE_MS);
        const headers = new Map();
        for (let grew = true; grew; ) {
            grew = false;
            for (const f of pool) {
                if (children.includes(f)) continue;
                if (!headers.has(f)) headers.set(f, tryRead(() => this.header(f)));
                const h = headers.get(f);
                if (h?.parentSession && known.has(h.parentSession)) {
                    children.push(f);
                    known.add(h.id);
                    grew = true;
                }
            }
        }
        const events = [...dshEvents(records, header.cwd), ...children.flatMap((f) => {
            const child = readRecords(f);
            return dshEvents(child, child[0]?.cwd || header.cwd);
        })];
        return { sessionId: id, cwd: header.cwd, start, transcripts: [file, ...children], events, warnings };
    },
    list() {
        const out = [];
        const root = this.sessionsDir();
        for (const project of safeReaddir(root)) {
            for (const id of safeReaddir(path.join(root, project))) {
                const file = this.sessionFile(path.join(root, project, id));
                if (!file) continue;
                // 每批事件一帧，第一条用户消息通常在前几十帧里
                const head = tryRead(() => readRecords(file, { maxFrames: 64 })) || [];
                const header = head[0];
                if (header?.type !== 'session' || header.parentSession || header.origin === 'subagent') continue;
                const user = head.find((r) => r.type === 'user/message' && (r.data?.source?.kind ?? 'user') === 'user');
                const preview = textOf(user?.data?.content);
                out.push({ id: header.id, cwd: header.cwd, start: toMs(header.createdAt), last: lstatSafe(file)?.mtimeMs, preview });
            }
        }
        return out;
    },
};

const ADAPTERS = { claude, codex, pi, dsh };

// ================================================================ 候选

function birthMs(stat) {
    // 部分文件系统拿不到创建时间（birthtimeMs 为 0），这时退回 ctime，宁可多保护
    return stat.birthtimeMs > 0 ? stat.birthtimeMs : Math.max(stat.ctimeMs, stat.mtimeMs);
}

// 会话时间窗口：从第一条记录前 5 秒到最后一次活动后 2 分钟。
// 有结束时间，清理更早的会话时才不会把会话结束后别的程序写出的文件算进来
class SessionWindow {
    constructor(start, end) {
        this.from = start - START_TOLERANCE_MS;
        this.to = end + END_TOLERANCE_MS;
    }

    has(ms) {
        return ms >= this.from && ms <= this.to;
    }
}

class GitIndex {
    constructor(window, cwd) {
        this.window = window;
        this.cwd = cwd;
        this.repos = new Map();
    }

    // 找到包含 p 的 git 仓库根目录；没有时返回 null
    rootOf(p) {
        let dir = p;
        for (;;) {
            const stat = lstatSafe(path.join(dir, '.git'));
            if (stat) return dir;
            const parent = path.dirname(dir);
            if (parent === dir) return null;
            dir = parent;
        }
    }

    tracked(root) {
        const key = norm(root);
        if (!this.repos.has(key)) {
            let files = null;
            try {
                const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
                files = out.split('\0').filter(Boolean).map((f) => norm(path.join(root, f)));
            } catch {
                files = null;
            }
            this.repos.set(key, files);
        }
        return this.repos.get(key);
    }

    // p 自己或它目录下有被 git 跟踪的文件。
    // 工作目录所在的仓库始终保护，哪怕是这次会话里 git init 的；其他会话期间新建的仓库（比如刚 clone 的）本身就是下载的东西，不算
    isTracked(p) {
        const root = this.rootOf(p);
        if (!root) return false;
        const rootStat = lstatSafe(path.join(root, '.git'));
        if (!isInside(this.cwd, root) && rootStat && this.window.has(birthMs(rootStat))) return false;
        const files = this.tracked(root);
        if (!files) return true; // 读不了索引时按受保护处理
        const key = norm(p);
        const prefix = key.endsWith(path.sep) ? key : key + path.sep;
        return files.some((f) => f === key || f.startsWith(prefix));
    }
}

// 统计目录：大小、文件数，并检查里面有没有不在会话时间窗口内建的条目、指向外部的链接
function inspectTree(root, window) {
    let size = 0;
    let files = 0;
    let visited = 0;
    let hasForeign = false;
    let externalLink = false;
    let truncated = false;
    const stack = [root];
    while (stack.length) {
        const dir = stack.pop();
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (++visited > WALK_LIMIT) {
                truncated = true;
                stack.length = 0;
                break;
            }
            const full = path.join(dir, entry.name);
            const stat = lstatSafe(full);
            if (!stat) continue;
            if (!window.has(birthMs(stat))) hasForeign = true;
            if (isLink(stat)) {
                let target = null;
                try {
                    target = fs.realpathSync(full);
                } catch {
                    target = null;
                }
                if (!target || !isInside(target, root)) externalLink = true;
                continue;
            }
            if (stat.isDirectory()) stack.push(full);
            else {
                files++;
                size += stat.size;
            }
        }
    }
    return { size, files, hasForeign, externalLink, truncated };
}

class CandidateSet {
    constructor({ cwd, window, sessionId, guard, git }) {
        Object.assign(this, { cwd, window, sessionId, guard, git });
        this.raw = new Map(); // norm(path) -> { path, sources:Set, evidence:[] }
        this.blocked = new Map(); // norm(path) -> 原因（被编辑过、先读后写）
        this.excluded = { preexisting: 0, later: 0, gitTracked: 0, protected: 0, link: 0, edited: 0, missing: 0 };
        this.excludedSeen = new Set();
        this.warnings = [];
    }

    add(p, source, evidence) {
        if (!p) return;
        const key = norm(p);
        let item = this.raw.get(key);
        if (!item) {
            item = { path: path.resolve(p), sources: new Set(), evidence: [] };
            this.raw.set(key, item);
        }
        item.sources.add(source);
        if (evidence && item.evidence.length < 3) item.evidence.push(snippet(evidence));
    }

    block(p, reason) {
        if (p) this.blocked.set(norm(p), reason);
    }

    exclude(p, reason) {
        const key = `${reason}|${norm(p)}`;
        if (this.excludedSeen.has(key)) return;
        this.excludedSeen.add(key);
        this.excluded[reason]++;
    }

    isNew(stat, p) {
        // 宿主按会话 ID 命名的临时目录及其下一层（如 Claude Code 的 <会话ID>/scratchpad）属于本会话，即使早于第一条记录
        const sid = this.sessionId.toLowerCase();
        const own = path.basename(p).toLowerCase() === sid || path.basename(path.dirname(p)).toLowerCase() === sid;
        if (stat.isDirectory() && own && isInside(p, TMP)) return true;
        return this.window.has(birthMs(stat));
    }

    // 不在时间窗口内：早于会话开始是「会话前就存在」，晚于会话结束是「会话结束后才出现」
    ageReason(stat) {
        return birthMs(stat) < this.window.from ? 'preexisting' : 'later';
    }

    // 从一个新建的路径往上找，直到上级不再是会话期间新建的。
    // 到了按会话 ID 命名的目录就停：再往上是宿主多个会话共用的目录（如 Temp\claude），即使它碰巧也是新建的
    rollUp(p) {
        let top = p;
        for (;;) {
            if (path.basename(top).toLowerCase() === this.sessionId.toLowerCase()) return top;
            const parent = path.dirname(top);
            if (parent === top || this.guard.reason(parent)) return top;
            const stat = lstatSafe(parent);
            if (!stat || !stat.isDirectory() || !this.isNew(stat, parent)) return top;
            top = parent;
        }
    }

    // 把一个候选根展开成最终候选：目录里混有旧条目时，不合并，改为逐个检查它的新子项
    resolve(p, out, depth = 0) {
        const stat = lstatSafe(p);
        if (!stat) return;
        if (this.guard.reason(p)) return this.exclude(p, 'protected');
        if (isLink(stat)) return this.exclude(p, 'link');
        if (!this.isNew(stat, p)) return this.exclude(p, this.ageReason(stat));
        if (this.blocked.has(norm(p))) return this.exclude(p, 'edited');
        if (this.git.isTracked(p)) return this.exclude(p, 'gitTracked');
        if (!stat.isDirectory()) {
            out.push({ path: p, kind: 'file', size: stat.size, files: 1, created: birthMs(stat), birth: stat.birthtimeMs });
            return;
        }
        const info = inspectTree(p, this.window);
        const blockedInside = [...this.blocked.keys()].some((k) => k.startsWith(norm(p) + path.sep));
        if (!info.hasForeign && !info.externalLink && !blockedInside && !info.truncated) {
            out.push({ path: p, kind: 'dir', size: info.size, files: info.files, created: birthMs(stat), birth: stat.birthtimeMs });
            return;
        }
        if (info.truncated && !info.hasForeign && !info.externalLink && !blockedInside) {
            this.warnings.push(`${p} 条目超过 ${WALK_LIMIT}，没能完整核对，已拆开逐个检查`);
        }
        if (depth > 40) return;
        let entries = [];
        try {
            entries = fs.readdirSync(p);
        } catch {
            return;
        }
        for (const name of entries) this.resolve(path.join(p, name), out, depth + 1);
    }

    build() {
        const roots = new Map();
        for (const [key, item] of this.raw) {
            const stat = lstatSafe(item.path);
            // 不合格的路径当场排除，不能留作候选根，否则会把它下面真正的新文件合并进来一起排除掉
            let reason = null;
            if (!stat) reason = 'missing';
            else if (this.blocked.has(key)) reason = 'edited';
            else if (this.guard.reason(item.path)) reason = 'protected';
            else if (isLink(stat)) reason = 'link';
            else if (!this.isNew(stat, item.path)) reason = this.ageReason(stat);
            if (reason) {
                this.exclude(item.path, reason);
                continue;
            }
            const top = this.rollUp(item.path);
            const topKey = norm(top);
            let root = roots.get(topKey);
            if (!root) {
                root = { path: top, sources: new Set(), evidence: [] };
                roots.set(topKey, root);
            }
            item.sources.forEach((s) => root.sources.add(s));
            for (const e of item.evidence) if (root.evidence.length < 3 && !root.evidence.includes(e)) root.evidence.push(e);
        }
        // 去掉被其他候选根包含的根
        const sorted = [...roots.values()].sort((a, b) => norm(a.path).length - norm(b.path).length);
        const kept = [];
        for (const root of sorted) {
            const parent = kept.find((k) => isInside(root.path, k.path));
            if (parent) {
                root.sources.forEach((s) => parent.sources.add(s));
                for (const e of root.evidence) if (parent.evidence.length < 3 && !parent.evidence.includes(e)) parent.evidence.push(e);
            } else kept.push(root);
        }
        const finals = [];
        for (const root of kept) {
            const out = [];
            this.resolve(root.path, out);
            for (const c of out) finals.push({ ...c, sources: [...root.sources], evidence: root.evidence });
        }
        // resolve 拆开目录后可能产生重复，按路径去重
        const unique = new Map();
        for (const c of finals) if (!unique.has(norm(c.path))) unique.set(norm(c.path), c);
        return [...unique.values()]
            .sort((a, b) => a.path.localeCompare(b.path))
            .map((c, i) => ({
                id: i + 1,
                path: c.path,
                kind: c.kind,
                size: c.size,
                files: c.files,
                created: new Date(c.created).toISOString(),
                birth: c.birth,
                sources: c.sources.sort(),
                evidence: c.evidence,
                group: dependencyGroup(c.path),
            }));
    }
}

const DEPENDENCY_DIRS = new Set(['node_modules', '.venv', 'venv', '.pnpm-store', 'vendor', '__pycache__', '.gradle', 'target']);

function dependencyGroup(p) {
    const parts = path.resolve(p).split(path.sep);
    for (let i = parts.length - 1; i >= 0; i--) {
        if (DEPENDENCY_DIRS.has(parts[i].toLowerCase())) return parts.slice(0, i + 1).join(path.sep);
    }
    return null;
}

// 时间扫描：工作目录递归扫，其余目录只看第一层，收会话期间新建的条目
function timeScan(set, extraDirs) {
    const roots = new Set();
    const trees = protectedTrees();
    const cwdIsBroad = [HOME, TMP, path.parse(set.cwd).root].some((r) => norm(r) === norm(set.cwd));
    let visited = 0;
    const visit = (dir, recursive) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (++visited > WALK_LIMIT) return;
            if (entry.name === '.git') continue;
            const full = path.join(dir, entry.name);
            if (trees.some((t) => isInside(full, t))) continue;
            const stat = lstatSafe(full);
            if (!stat || isLink(stat)) continue;
            if (set.isNew(stat, full)) set.add(full, 'scan', null);
            else if (recursive && stat.isDirectory()) visit(full, true);
        }
    };
    visit(set.cwd, !cwdIsBroad);
    roots.add(norm(set.cwd));
    for (const dir of extraDirs) {
        const key = norm(dir);
        if (roots.has(key) || isInside(dir, set.cwd)) continue;
        if (trees.some((t) => isInside(dir, t))) continue;
        const stat = lstatSafe(dir);
        if (!stat || !stat.isDirectory()) continue;
        roots.add(key);
        visit(dir, false);
    }
    if (visited > WALK_LIMIT) set.warnings.push(`时间扫描访问的条目超过 ${WALK_LIMIT}，扫描提前结束，可能有遗漏`);
}

function isOwnCommand(command) {
    const c = CASE_INSENSITIVE ? command.toLowerCase() : command;
    const planDir = CASE_INSENSITIVE ? PLAN_DIR.toLowerCase() : PLAN_DIR;
    return c.includes('session-cleanup.mjs') || c.includes(planDir + path.sep) || c.includes(planDir.replaceAll('\\', '/') + '/');
}

// 按时间顺序过一遍事件。会话里还没写出过的文件先被读、被编辑、或被写工具标成「更新」，
// 说明它在会话前就存在，标记为受保护；会话里自己写出的文件之后再读再改不受影响。
function collect(session, set) {
    const written = new Set();
    for (const event of session.events) {
        const cwd = event.cwd || session.cwd;
        if (event.ok === false) continue;
        if (event.kind === 'read' || event.kind === 'edit') {
            for (const p of event.paths || []) if (!written.has(norm(p))) set.block(p, event.kind);
            continue;
        }
        if (event.kind === 'write') {
            for (const p of event.paths || []) {
                if (event.created === false && !written.has(norm(p))) set.block(p, 'edit');
                else set.add(p, 'write', `${event.tool}: ${p}`);
                written.add(norm(p));
            }
        }
        // 跳过本技能自己的命令：清单内容被 cat 出来后不能反过来当成证据
        if (event.kind === 'shell' && event.command && !isOwnCommand(event.command)) {
            for (const p of commandPaths(event.command, cwd)) set.add(p, 'command', `${event.tool}: ${event.command}`);
            for (const p of outputPaths(event.output, cwd)) set.add(p, 'output', `${event.tool}: ${event.command}`);
        }
    }
    const extraDirs = new Set();
    for (const item of set.raw.values()) if (lstatSafe(item.path)) extraDirs.add(path.dirname(item.path));
    return extraDirs;
}

// ================================================================ 命令：scan / sessions

function scanCommand(args) {
    const adapter = adapterFor(args.host);
    const session = adapter.load(args);
    const cwd = path.resolve(args.cwd || session.cwd || process.cwd());
    // 主会话和子代理的事件按时间交错排好，「先读后写」的判断才准
    const tsOf = (e) => (Number.isFinite(e.ts) ? e.ts : 0);
    session.events.sort((a, b) => tsOf(a) - tsOf(b));
    // 结束时间取最后一次活动：事件时间和记录文件的修改时间里最晚的那个
    const end = [...session.events.map(tsOf), ...session.transcripts.map((f) => lstatSafe(f)?.mtimeMs ?? 0)].reduce((a, b) => Math.max(a, b), session.start);
    const window = new SessionWindow(session.start, end);
    const guard = makeGuard(cwd);
    const git = new GitIndex(window, cwd);
    const set = new CandidateSet({ cwd, window, sessionId: session.sessionId, guard, git });
    set.warnings.push(...(session.warnings || []));
    const extraDirs = collect({ ...session, cwd }, set);
    timeScan(set, extraDirs);
    const candidates = set.build();
    const plan = {
        version: 1,
        host: args.host,
        sessionId: session.sessionId,
        cwd,
        sessionStart: new Date(session.start).toISOString(),
        sessionEnd: new Date(end).toISOString(),
        scannedAt: new Date().toISOString(),
        platform: process.platform,
        transcripts: session.transcripts,
        candidates,
        excluded: set.excluded,
        warnings: set.warnings,
    };
    fs.mkdirSync(PLAN_DIR, { recursive: true });
    const planFile = path.join(PLAN_DIR, `plan-${args.host}-${session.sessionId}-${Date.now()}.json`);
    fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const totalSize = candidates.reduce((sum, c) => sum + c.size, 0);
    print({ plan: planFile, candidates: candidates.length, totalSize, excluded: set.excluded, warnings: set.warnings });
}

function sessionsCommand(args) {
    const adapter = adapterFor(args.host);
    const cwd = path.resolve(args.cwd || process.cwd());
    const limit = Number(args.limit || 10);
    if (!Number.isInteger(limit) || limit < 1) fail(1, `--limit 必须是正整数：${args.limit}`);
    const list = adapter
        .list(cwd)
        .filter((s) => s.cwd && norm(s.cwd) === norm(cwd))
        .sort((a, b) => b.last - a.last)
        .slice(0, limit)
        .map((s) => ({ id: s.id, start: iso(s.start), last: iso(s.last), preview: s.preview ? snippet(s.preview, 60) : '' }));
    print(list);
}

function iso(ms) {
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// ================================================================ 命令：apply

function parseIds(spec, max) {
    const ids = new Set();
    for (const part of String(spec || '').split(/[,，\s]+/).filter(Boolean)) {
        const range = part.match(/^(\d+)(?:-(\d+))?$/);
        if (!range) fail(1, `编号格式不对：${part}`);
        const from = Number(range[1]);
        const to = Number(range[2] || range[1]);
        if (from < 1 || to < from || to > max) fail(1, `编号超出范围：${part}（清单共 ${max} 项）`);
        for (let i = from; i <= to; i++) ids.add(i);
    }
    if (!ids.size) fail(1, '没有给出要删除的编号');
    return [...ids].sort((a, b) => a - b);
}

function applyCommand(args) {
    if (!args.plan) fail(1, '缺少 --plan');
    let plan;
    try {
        plan = JSON.parse(fs.readFileSync(args.plan, 'utf8'));
    } catch (error) {
        fail(1, `读不了清单文件 ${args.plan}：${error.message}`);
    }
    if (plan.version !== 1 || !Array.isArray(plan.candidates)) fail(1, `不是 session-cleanup 的清单文件：${args.plan}`);
    if (plan.platform !== process.platform) fail(1, `清单是在 ${plan.platform} 上生成的，不能在 ${process.platform} 上执行`);
    const ids = parseIds(args.ids, plan.candidates.length);
    const guard = makeGuard(plan.cwd);
    const git = new GitIndex(new SessionWindow(Date.parse(plan.sessionStart), Date.parse(plan.sessionEnd)), plan.cwd);
    const results = [];
    const ready = [];
    for (const id of ids) {
        const c = plan.candidates.find((x) => x.id === id);
        const skip = (reason) => results.push({ id, path: c.path, status: 'skipped', reason });
        const stat = lstatSafe(c.path);
        if (!stat) skip('已经不存在');
        else if (isLink(stat)) skip('变成了链接');
        else if ((stat.isDirectory() ? 'dir' : 'file') !== c.kind) skip('类型变了');
        else if (Math.abs(stat.birthtimeMs - c.birth) > 1) skip('创建时间和扫描时不一致，可能被替换过');
        else if (guard.reason(c.path)) skip('位于受保护目录');
        else if (git.isTracked(c.path)) skip('已被 git 跟踪');
        else ready.push(c);
    }
    let trashed = [];
    if (ready.length) {
        const outcome = IS_WIN ? recycleWindows(ready) : IS_MAC ? trashMac(ready) : null;
        if (!outcome) fail(3, `不支持的平台 ${process.platform}：只支持 Windows 回收站和 macOS 废纸篓，什么都没删`);
        trashed = outcome;
    }
    for (const r of trashed) results.push(r);
    results.sort((a, b) => a.id - b.id);
    const done = results.filter((r) => r.status === 'trashed');
    print({
        trashed: done.length,
        totalSize: done.reduce((sum, r) => sum + (plan.candidates.find((c) => c.id === r.id)?.size || 0), 0),
        restoreFrom: IS_WIN ? '回收站' : '废纸篓',
        results,
    });
    if (done.length !== results.length) process.exitCode = 4;
}

// Windows：用 SHFileOperation 带 FOF_ALLOWUNDO 移到回收站。
// 不用 Microsoft.VisualBasic 的 SendToRecycleBin：它在非交互进程里会静默改成永久删除。
// FOF_WANTNUKEWARNING 让放不进回收站（文件过大等）的项弹窗确认，而不是直接永久删除。
const WINDOWS_RECYCLE_PS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not [Environment]::UserInteractive) { [Console]::Error.WriteLine('当前进程不是交互会话，系统回收站不可用'); exit 3 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SessionCleanupRecycle {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct SHFILEOPSTRUCT {
        public IntPtr hwnd; public uint wFunc; public string pFrom; public string pTo; public ushort fFlags;
        [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted; public IntPtr hNameMappings; public string lpszProgressTitle;
    }
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHFileOperation(ref SHFILEOPSTRUCT op);
    // FO_DELETE = 3；0x4054 = FOF_WANTNUKEWARNING | FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT
    public static int Recycle(string path, out bool aborted) {
        var op = new SHFILEOPSTRUCT();
        op.wFunc = 3;
        op.pFrom = path + "\0\0";
        op.fFlags = 0x4054;
        int code = SHFileOperation(ref op);
        aborted = op.fAnyOperationsAborted;
        return code;
    }
}
'@
# Windows PowerShell 5.1 的 ConvertFrom-Json 把整个数组当成一个对象输出，经过 ForEach-Object 才会展开成逐项
$items = @(Get-Content -LiteralPath $env:SESSION_CLEANUP_LIST -Raw -Encoding UTF8 | ConvertFrom-Json | ForEach-Object { $_ })
$results = New-Object System.Collections.Generic.List[object]
foreach ($item in $items) {
    $p = [string] $item.path
    $root = [IO.Path]::GetPathRoot($p)
    $fixed = $false
    try { $fixed = ([IO.DriveInfo]::new($root).DriveType -eq 'Fixed') } catch { $fixed = $false }
    if (-not $fixed -or $root.StartsWith('\\')) { $results.Add([pscustomobject]@{ id = $item.id; status = 'skipped'; reason = '不在本地固定磁盘上，没有回收站' }); continue }
    $aborted = $false
    $code = [SessionCleanupRecycle]::Recycle($p, [ref] $aborted)
    if ($code -ne 0 -or $aborted -or (Test-Path -LiteralPath $p)) {
        $results.Add([pscustomobject]@{ id = $item.id; status = 'failed'; reason = "移到回收站失败（代码 $code$(if ($aborted) { '，用户取消' })）" })
    } else {
        $results.Add([pscustomobject]@{ id = $item.id; status = 'trashed'; reason = '' })
    }
}
# 逐项核对确实进了回收站：按原位置和名称在回收站里找
$bin = (New-Object -ComObject Shell.Application).NameSpace(10)
$binItems = @($bin.Items())
foreach ($r in $results) {
    if ($r.status -ne 'trashed') { continue }
    $p = [string] (@($items | Where-Object { $_.id -eq $r.id })[0].path)
    $leaf = Split-Path $p -Leaf
    $from = (Split-Path $p -Parent).TrimEnd('\')
    $hit = $binItems | Where-Object {
        $origin = [string] $_.ExtendedProperty('System.Recycle.DeletedFrom')
        if (-not $origin) { $origin = [string] $bin.GetDetailsOf($_, 1) }
        ($_.Name -eq $leaf -or $_.Name -eq [IO.Path]::GetFileNameWithoutExtension($leaf)) -and $origin.TrimEnd('\') -eq $from
    } | Select-Object -First 1
    if (-not $hit) { $r.status = 'unverified'; $r.reason = '已从原位置移走，但在回收站里没找到，可能被永久删除' }
}
$results | ConvertTo-Json -Depth 3 -Compress
`;

function recycleWindows(items) {
    fs.mkdirSync(PLAN_DIR, { recursive: true });
    const listFile = path.join(PLAN_DIR, `apply-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(listFile, JSON.stringify(items.map((c) => ({ id: c.id, path: c.path }))));
    try {
        const encoded = Buffer.from(WINDOWS_RECYCLE_PS, 'utf16le').toString('base64');
        const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
            encoding: 'utf8',
            env: { ...process.env, SESSION_CLEANUP_LIST: listFile },
            maxBuffer: 64 * 1024 * 1024,
        });
        if (run.error) fail(3, `启动 powershell.exe 失败，什么都没删：${run.error.message}`);
        if (run.status === 3) fail(3, `${(run.stderr || '').trim() || '系统回收站不可用'}，什么都没删`);
        if (run.status !== 0) fail(2, `回收站脚本出错（退出码 ${run.status}）：${(run.stderr || '').trim()}`);
        const parsed = JSON.parse((run.stdout || '').trim() || '[]');
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        return rows.map((r) => {
            const item = items.find((c) => c.id === r.id);
            if (!item) fail(2, `回收站脚本返回了无法识别的结果：${JSON.stringify(r)}`);
            return { id: r.id, path: item.path, status: r.status, reason: r.reason || '' };
        });
    } finally {
        fs.rmSync(listFile, { force: true });
    }
}

// macOS：优先用系统自带的 /usr/bin/trash（macOS 15 起），没有时让 Finder 移到废纸篓。路径都通过 argv 传，不拼进脚本
function trashMac(items) {
    const hasTrash = fs.existsSync('/usr/bin/trash');
    const hasOsascript = fs.existsSync('/usr/bin/osascript');
    if (!hasTrash && !hasOsascript) fail(3, '找不到 /usr/bin/trash 和 /usr/bin/osascript，废纸篓不可用，什么都没删');
    return items.map((c) => {
        const run = hasTrash
            ? spawnSync('/usr/bin/trash', [c.path], { encoding: 'utf8' })
            : spawnSync('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)', '-e', 'end run', c.path], { encoding: 'utf8' });
        if (run.status === 0 && !fs.existsSync(c.path)) return { id: c.id, path: c.path, status: 'trashed', reason: '' };
        return { id: c.id, path: c.path, status: 'failed', reason: `移到废纸篓失败：${(run.stderr || '').trim() || `退出码 ${run.status}`}` };
    });
}

// ================================================================ 入口

function parseArgs(argv) {
    const [command, ...rest] = argv;
    const args = { command };
    for (let i = 0; i < rest.length; i++) {
        const flag = rest[i];
        if (!flag.startsWith('--')) fail(1, `多余的参数：${flag}`);
        const name = flag.slice(2);
        const value = rest[i + 1];
        if (value === undefined || value.startsWith('--')) fail(1, `${flag} 缺少值`);
        args[name] = value;
        i++;
    }
    return args;
}

function print(value) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.command === 'apply') return applyCommand(args);
    if (args.command !== 'scan' && args.command !== 'sessions') {
        fail(1, '用法：session-cleanup.mjs <scan|sessions|apply> [--host claude|codex|pi|dsh] [--session ID] [--plan 文件 --ids 编号]');
    }
    if (!ADAPTERS[args.host]) fail(1, `--host 必须是 claude、codex、pi 或 dsh：${args.host ?? '（未提供）'}`);
    return args.command === 'scan' ? scanCommand(args) : sessionsCommand(args);
}

function adapterFor(host) {
    return ADAPTERS[host];
}

try {
    main();
} catch (error) {
    if (error instanceof ExitError) {
        process.stderr.write(`session-cleanup: ${error.message}\n`);
        process.exit(error.code);
    }
    throw error;
}
