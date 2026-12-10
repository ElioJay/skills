# flow 插件

`/flow:ship <需求>`：从一句需求一路交付到本地提交的编排命令，适合中小型的新功能开发。

- **内容层**：编排直接复用 [Matt Pocock 的 skills](https://github.com/mattpocock/skills)（grill-with-docs、to-spec、to-tickets、implement、tdd、code-review、retro），上游文件不做任何修改。
- **自动化层**：参考 Trellis（mindfold-ai/Trellis）"用 hook 注入上下文"的思路，自己写了 4 个 Node hook。只借鉴思路，不含它的代码。

## 流程

```text
/flow:ship <需求>
  0. 准备：读配置；仓库第一次使用时先跑 setup-matt-pocock-skills（Local markdown）
  1. grilling + domain-modeling 追问需求 → to-spec 写 spec → to-tickets 起草拆单
  2. 【闸口 1】一次确认 spec、测试接缝、拆单列表 → 写工单，本地提交
  3. 按依赖逐张派子代理：implement（TDD + 单张工单的 code-review）→ 本地提交
     SubagentStop 校验未通过就打回，打回满 3 次后停下来问你
  4. 整体 code-review（基准为 feature 开始前的 commit）+ retro 建议
  5. 【闸口 2】你勾选要修的问题和要落地的建议 → 执行并本地提交
```

全程只在当前分支上工作：不建分支、不建 worktree、不 push。

## 安装

本插件通过本地 marketplace 安装，Claude Code 直接读取本仓库里的文件，不复制，也不需要 push：

```bash
claude plugin marketplace add <本仓库在本机的路径>
claude plugin install flow@eliojay-local
```

修改插件文件后，新开会话或执行 `/reload-plugins` 即可生效。不想用时可以停用，需要时再启用：

```bash
claude plugin disable flow@eliojay-local
claude plugin enable flow@eliojay-local
```

依赖（都已装在用户级 `~/.claude/skills`）：setup-matt-pocock-skills、grilling、domain-modeling、to-spec、to-tickets、implement、tdd、codebase-design、code-review、retro、writing-for-agents。

## 配置

两级配置，后者逐项覆盖前者，两个文件都可以不存在：

| 文件 | 作用 |
|---|---|
| `~/.claude/flow.json` | 用户级默认值 |
| `<repo>/.claude/flow.json` | 项目级覆盖 |

```json
{
  "artifactsDir": ".scratch",
  "testCommand": "npm test"
}
```

- `artifactsDir`：规划产物目录，默认 `.scratch`。v1 只能填项目内的单层目录名，填了不合法的值会回落到默认值。所有组件都通过 `hooks/lib.mjs` 里的 `resolveArtifactsDir` 取这个路径，以后要支持把产物放到单独仓库，只需要改这一处。
- `testCommand`：可省略。省略时按 `npm test`、`mvn -q test`、`python -m pytest`、`go test ./...` 的顺序自动探测；都探测不到时，`/flow:ship` 会在闸口 1 问你，并把答案写进项目配置。

## 产物

```text
<repo>/<artifactsDir>/
├── .gitignore                 # 只有一行 state.json
└── <feature-slug>/
    ├── spec.md                # to-spec 的产出
    ├── issues/NN-<slug>.md    # to-tickets 的产出
    └── state.json             # 运行时状态，不入库
```

- spec 和工单跟着每张工单的 commit 一起入库。
- 工单的 `Status` 沿用 Matt 的词汇：初始为 `ready-for-agent`，完成后为 `done`，被跳过时为 `blocked`。
- `state.json` 的字段：`phase`（`planning` / `implementing` / `reviewing` / `done`）、`baseCommit`，以及 `tickets.NN`（`startCommit`、`baseline`、`attempts`、`passed`、`failed`、`lastFailure`）。

## Hooks

所有 hook 在没有未完成 feature 的仓库里都不输出任何内容。

| 事件 | 脚本 | 作用 |
|---|---|---|
| SessionStart | `session-start.mjs` | 新会话、/clear 或压缩上下文后，注入未完成 feature 的进度摘要 |
| UserPromptSubmit | `prompt-submit.mjs` | 每轮注入一行当前进度 |
| PreToolUse (Agent) | `inject-ticket.mjs` | 派发 prompt 首行带 `<!-- flow-ticket: … -->` 的子代理时，注入 spec 和工单全文，并记录派发基线 |
| SubagentStop | `verify-ticket.mjs` | 工单子代理结束时校验四项：Status 为 done、有新 commit、没有新增的未提交改动、测试通过。不通过就打回，满 3 次后标记 failed。子代理还有没回报的后台任务（比如后台审查子代理）时，这次停止只是在等待，不校验也不计次数 |

hook 命令写成 `node "${CLAUDE_PLUGIN_ROOT}/hooks/…"`，路径必须放在双引号里。实测 Claude Code 2.1.337（Windows）的行为是：

- 只做 `${CLAUDE_PLUGIN_ROOT}` 文本替换，不导出同名环境变量。所以如果写成 `$CLAUDE_PLUGIN_ROOT`，在 bash 里会展开成空值。
- 替换出来的路径是反斜杠形式（`X:\…\plugins\flow`）。放在双引号里，bash 会保留 `\C`、`\s` 这类普通字符前的反斜杠；去掉引号，反斜杠就会被吞掉。

## 测试

```bash
node tests/check-flow-plugin.mjs
```

测试位于仓库根目录的 `tests/`。按本仓库的约定，这个目录被 `.gitignore` 忽略，测试只保留在本地。
