// session-start.mjs —— SessionStart hook
// 新会话、/clear、压缩上下文后，若仓库里有未完成的 /flow:ship feature，注入几行进度摘要；否则不输出任何内容。
import { describeFeature, findProjectRoot, listActiveFeatures, readStdin } from './lib.mjs';

const input = await readStdin();
const features = listActiveFeatures(findProjectRoot(input.cwd));
if (features.length) {
    const lines = ['[flow] 本仓库有未完成的 /flow:ship 任务：'];
    for (const f of features) lines.push(`- ${describeFeature(f)}`);
    lines.push('用户要继续时运行 /flow:ship 继续 <slug>。');
    process.stdout.write(lines.join('\n') + '\n');
}
