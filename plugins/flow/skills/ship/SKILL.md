---
name: ship
description: 从一句需求一路交付到本地提交的编排命令。依次执行：grilling 对齐需求 → 写 spec → 闸口 1（一次确认 spec、测试接缝和拆单）→ 按依赖逐张工单派子代理 TDD 实现并本地提交 → 整体 code-review 与 retro → 闸口 2。基于 Matt Pocock 的 skills，规划产物写在项目内的 .scratch/（目录名可配置）。也用于继续一个未完成的 feature（/flow:ship 继续 <slug>）。不要用于：改文案、修一个明确的小 bug、只想把想法聊清楚而不写代码（用 grill-me）。
disable-model-invocation: true
argument-hint: "<需求描述> | 继续 [feature-slug]"
---

# /flow:ship

主会话是**编排者**：负责对齐、调度和汇总，代码由工单子代理来写。和用户交流用中文；需要用户决定的事一律用 AskUserQuestion（每次最多 4 题，推荐项放第一个并标"(推荐)"）。

## 硬约束

- 只在当前分支上工作：不建分支、不建 worktree、不切分支、不 push。
- 只在三处停下来问用户：闸口 1、闸口 2、工单校验失败。例外只有两个：仓库首次使用时 setup 的问答，以及开工前工作区不干净时的确认。其余步骤自动连续执行，不要每做完一步就汇报并等待。
- Matt Pocock 的手动 skill 设置了 `disable-model-invocation`，不能用 Skill 工具调用。需要时读 `~/.claude/skills/<name>/SKILL.md` 原文照做，涉及 `setup-matt-pocock-skills`、`to-spec`、`to-tickets`、`implement`、`retro`。可以直接用 Skill 工具调用的是 `grilling`、`domain-modeling`、`tdd`、`code-review`、`writing-for-agents`。
- Matt 文档里出现的 `.scratch/` 一律换成下文的 `<A>`。
- 规划文档（spec、工单、GLOSSARY、ADR）正文用中文；文件名、slug、`Status:` 的取值和模板里的英文标题保持英文。
- 提交时只 `git add` 本步改过的文件，不用 `git add -A`；commit message 用英文。

## 0. 准备

1. 运行 `git rev-parse --show-toplevel`，确认在 git 仓库里；不是就停下告诉用户，不要自行 `git init`。下文 `<repo>` 指仓库根目录。如果仓库还没有任何 commit（`git rev-parse HEAD` 失败），先做一次 `git commit --allow-empty -m "chore: initial commit"`，给后面的 baseCommit 一个基准。
2. 读配置：`~/.claude/flow.json` 是默认值，`<repo>/.claude/flow.json` 逐项覆盖，两个文件都可以不存在。字段如下：
   - `artifactsDir`：规划产物目录，默认 `.scratch`，只能填项目内的单层目录名。下文 `<A>` = `<repo>/<artifactsDir>`。
   - `testCommand`：测试命令，可以省略。
3. `<A>/.gitignore` 不存在时创建它，内容只有一行 `state.json`（运行时状态不入库）。
4. `docs/agents/issue-tracker.md` 不存在时，读 `~/.claude/skills/setup-matt-pocock-skills/SKILL.md` 照做，Issue tracker 推荐 **Local markdown**。写完后，如果 artifactsDir 不是 `.scratch`，把 `docs/agents/issue-tracker.md` 里的 `.scratch` 全部替换成 artifactsDir。
5. 判断是不是续跑：扫描 `<A>/*/state.json`，找出 `phase` 不是 `done` 的 feature。
   - 参数是"继续 [slug]"：继续对应的 feature（只有一个未完成时可以省略 slug），按 phase 跳转：`planning` 跳到第 2 步，`implementing` 跳到第 3 步，`reviewing` 跳到第 4 步。
   - 参数是新需求，但存在未完成的 feature：用 AskUserQuestion 问用户是先继续旧的，还是另开一个新 feature。
6. `git status --porcelain` 有输出时，把改动列出来，用 AskUserQuestion 问用户：先自己处理再继续（推荐），或者保持不动直接开始（这些改动不会被本流程提交）。

## 1. 对齐需求

1. 用 Skill 工具依次调用 `grilling` 和 `domain-modeling`（效果等同 `/grill-with-docs`），以参数里的需求为起点追问到双方达成共识。GLOSSARY 和 ADR 按 domain-modeling 的规则随时更新。
2. 给 feature 取一个英文 kebab-case 的 slug，创建 `<A>/<slug>/state.json`：
   ```json
   { "phase": "planning", "baseCommit": "<当前 HEAD 的完整 SHA>", "tickets": {} }
   ```
3. 读 `~/.claude/skills/to-spec/SKILL.md` 照做，spec 写到 `<A>/<slug>/spec.md`。其中"与用户确认测试接缝"这一步不单独问，放进闸口 1；不打 triage 标签。
4. 确定测试命令：配置里有 `testCommand` 就用它。否则按下面的顺序探测：`package.json` 有 test 脚本用 `npm test`；有 `pom.xml` 用 `mvn -q test`；有 `pyproject.toml` 或 `pytest.ini` 用 `python -m pytest`；有 `go.mod` 用 `go test ./...`。都探测不到，就放进闸口 1 问用户。
5. 读 `~/.claude/skills/to-tickets/SKILL.md`，只做到第 3 步（起草垂直切片和阻塞关系）。第 4 步"Quiz the user"并入闸口 1。

## 2. 闸口 1

先在回复正文里列出以下内容：
- spec 的路径和不超过 5 行的摘要；
- 测试接缝，每条一句话，写清测什么、漏什么；
- 拆单列表：编号、标题、Blocked by、交付的端到端行为；
- 测试命令。

然后用 AskUserQuestion 问用户是否通过。不通过就按用户的意见修改，改完再问，直到通过为止。

通过后依次执行：
1. 按 to-tickets 第 5 步的 Local files 方式写工单文件 `<A>/<slug>/issues/NN-<ticket-slug>.md`，`Status` 初始为 `ready-for-agent`。
2. 如果测试命令是用户在本闸口给出的，把它写进 `<repo>/.claude/flow.json` 的 `testCommand`。
3. 把 state.json 的 `phase` 改为 `implementing`。
4. 本地提交一次，message 为 `docs(flow): add spec and tickets for <slug>`。提交内容包括 `<A>/.gitignore`、`<A>/<slug>/` 下的 spec 和工单，以及本次流程新建或修改的 GLOSSARY、ADR、`docs/agents/`、`.claude/flow.json` 和 CLAUDE.md 片段。

## 3. 逐单实现

这一步除非工单校验失败，否则不停下来。循环执行，直到所有工单都是 `done`：

1. **选工单**：读 `<A>/<slug>/issues/`，选出满足以下条件的工单中编号最小的一张：Status 不是 `done` 也不是 `blocked`，并且 Blocked by 里的工单全部是 `done`。如果还有未完成的工单却一张都选不出来（依赖了 blocked 的工单，或依赖成环），按第 4 小步的失败处理。
2. **派发**：用 Agent 工具派发，`subagent_type` 为 `general-purpose`，`description` 为 `flow <slug> ticket NN`。prompt 的**第一行必须原样写成**：

   `<!-- flow-ticket: <A 相对 repo 的路径，用正斜杠>/<slug>/issues/NN-<ticket-slug>.md -->`

   PreToolUse hook 靠这一行注入 spec 和工单全文，SubagentStop hook 也靠它做完成校验。第一行之后接下面这段：
   ```text
   你在执行 flow 工作流里的一张工单。上方已经注入了 spec 和工单全文；如果没有看到，就自己去读这两个文件。
   1. 读 ~/.claude/skills/implement/SKILL.md 并照做，工单引用就是第一行标记里的路径。
   2. 测试接缝已在 spec 阶段和用户确认过，tdd 要求的"与用户确认接缝"视为已完成。你不能向用户提问：遇到真正的歧义，就在最终回复里写清楚，然后结束。
   3. 测试命令：<testCommand>。
   4. 完成标准如下，结束时 hook 会逐条校验，不满足会把你打回：
      - 测试命令通过；
      - 工单文件的 Status 行改为 done，并放进最后一次提交；
      - 所有改动都已提交：只 git add 你改过的文件，message 用英文并带工单号，例如 "feat: add csv export (ticket 02)"；
      - 不 push，不建分支，也不切换分支。
   5. 派发其他子代理时，不要在它们的 prompt 里复制第一行的标记。
   6. 最终回复用中文，不超过 10 行：做了什么、commit 列表、code-review 的发现和处理、遗留问题。
   ```
3. **看结果**：等这个子代理的完成通知（task-notification）到了再读 `<A>/<slug>/state.json` 里的 `tickets.NN`。子代理的回报消息比完成通知先到，那时 SubagentStop hook 可能还在跑测试，读到的是旧状态。
   - `passed: true`：回到第 1 小步，做下一张。
   - `failed: true`：进入第 4 小步。
   - 两个字段都没有，说明 hook 没有运行，或者子代理结束时还有没回报的后台任务、hook 跳过了校验：主会话自己核对，跑测试命令、看工单 Status、看 `git status`。全部满足就把 `passed` 写成 true 继续；否则按失败处理。
4. **失败处理**：停下来。先列出失败的工单、`lastFailure` 里的错误，以及子代理回复里提到已经尝试过的修法，再用 AskUserQuestion 让用户三选一：
   - 改 spec 或工单后重跑这张（推荐）：和用户一起改完再重新派发，hook 会把打回计数清零；
   - 用户手动接手：等用户说"继续"，核对通过后再做下一张；
   - 跳过：把工单 Status 改为 `blocked` 并提交，继续做不依赖它的工单，在闸口 2 集中列出。

## 4. 整体审查与闸口 2

1. 把 state.json 的 `phase` 改为 `reviewing`。
2. 跑一次测试命令，记录结果。
3. 用 Skill 工具调用 `code-review`：固定点是 state.json 里的 `baseCommit`，spec 路径是 `<A>/<slug>/spec.md`。
4. 读 `~/.claude/skills/retro/SKILL.md` 照做，复盘范围是本次 feature。只产出建议，不落地。
5. 在回复正文里依次给出：
   - 测试结果；
   - `git log --oneline <baseCommit>..HEAD` 的输出；
   - `## Standards` 和 `## Spec` 两个维度的审查原文，不合并、不重新排序；
   - retro 的改进候选，按严重度排序；
   - 被跳过的工单。
6. 闸口 2：用 AskUserQuestion（多选）让用户勾选要修的审查问题和要落地的 retro 建议，条目多时拆成两题。然后按勾选执行：修代码沿用 `tdd`；改规则文件遵循 retro 和 `writing-for-agents` 的建议。每一类改动单独做一次本地提交。
7. 把 state.json 的 `phase` 改为 `done`，用不超过 3 行的总结收尾。
