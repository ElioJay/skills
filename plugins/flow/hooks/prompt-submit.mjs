// prompt-submit.mjs —— UserPromptSubmit hook
// 每轮对话注入一行当前进度；仓库里没有未完成的 feature 时不输出任何内容。
import { describeFeature, findProjectRoot, listActiveFeatures, readStdin } from './lib.mjs';

const input = await readStdin();
const features = listActiveFeatures(findProjectRoot(input.cwd));
if (features.length) {
    process.stdout.write(`[flow] ${features.map(describeFeature).join(' | ')}\n`);
}
