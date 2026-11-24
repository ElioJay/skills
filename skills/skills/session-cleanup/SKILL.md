---
name: session-cleanup
description: 任务做完后，找出当前会话里 agent 下载或生成的临时文件（下载的安装包和压缩包、解压目录、克隆的参考仓库、测试脚手架和探针脚本、日志截图、依赖目录、scratchpad 等），列成编号清单，用户确认后移到回收站（Windows）或废纸篓（macOS），绝不永久删除。用户输入 /session-cleanup（Claude Code、DeepSeek Harness）、$session-cleanup（Codex）或 /skill:session-cleanup（pi）时使用，仅手动调用；可带参数 list 或会话 ID，清理本项目更早的会话。不要用于：① 删除用户点名的具体文件（直接按删除确认规则处理）；② 清理磁盘、全局缓存或查不到会话记录的历史积压；③ 删除冗余代码（用 code-slimming）；④ 清理 git 分支或工作区。
argument-hint: [list | <会话ID>]
disable-model-invocation: true
---

# 清理会话产生的文件

用户的输入：用户在 `/session-cleanup`（Claude Code、DeepSeek Harness）、`$session-cleanup`（Codex）或 `/skill:session-cleanup`（pi）后面写的内容，可能为空。Claude Code 会把这段内容附在本文末尾的 `ARGUMENTS:` 之后；其他宿主里，它就在用户那条消息里。

找候选、排除受保护的文件、移到回收站，都由 `scripts/session-cleanup.mjs` 完成。你只负责给候选分类、把清单给用户看、拿到确认后把编号交给脚本。**不要自己用 rm、Remove-Item、del 或任何命令删除文件，也不要自己拼要删的路径。**

下文的「提问工具」指宿主的交互式提问工具：Claude Code 用 AskUserQuestion，Codex 用 request_user_input，DeepSeek Harness 用 ask_user_question。pi 没有提问工具，就在回复里列出选项直接问用户，等用户回答后再继续。命令里的 `<skill-dir>` 是本 SKILL.md 所在的目录（Claude Code 里是 `${CLAUDE_SKILL_DIR}`，其他宿主载入本技能时会给出它的位置）。脚本需要 Node.js 22.15 或更新版本。

## 第一步：确定会话

- 用户的输入为空：清理当前会话，直接进入第二步。
- 用户的输入是 `list`：先列出本项目最近的会话，让用户选一个：

  ```powershell
  node '<skill-dir>/scripts/session-cleanup.mjs' sessions --host <claude|codex|pi|dsh>
  ```

  输出里每个会话有 `id`、开始和最后活动时间、第一条用户消息的开头。把它们编号列出来，用提问工具让用户选（选项放不下时，列出最近 3 个，其余让用户在「其他」里写编号）。选中后在第二步的命令里加 `--session '<会话ID>'`。
- 用户的输入是一个会话 ID：在第二步的命令里加 `--session '<会话ID>'`。

## 第二步：扫描

在 shell 里运行与当前宿主对应的那条命令，参数用单引号包住：

```powershell
# Claude Code（清理更早的会话时，把 ${CLAUDE_SESSION_ID} 换成选中的会话 ID）
node '<skill-dir>/scripts/session-cleanup.mjs' scan --host claude --session '${CLAUDE_SESSION_ID}'

# Codex：脚本通过 Codex 注入的环境变量 CODEX_THREAD_ID 找到当前会话
node '<skill-dir>/scripts/session-cleanup.mjs' scan --host codex

# pi：脚本通过 pi 注入的环境变量 PI_SESSION_ID、PI_SESSION_FILE 找到当前会话
node '<skill-dir>/scripts/session-cleanup.mjs' scan --host pi

# DeepSeek Harness：脚本通过环境变量 DSH_SESSION_ID 找到当前会话
node '<skill-dir>/scripts/session-cleanup.mjs' scan --host dsh
```

按退出码处理：

- **0**：stdout 给出清单文件（plan）的路径和统计。读清单文件，进入第三步。`candidates` 为空时，告诉用户没找到这次会话产生的文件，附上 `excluded` 里各类排除的数量，然后结束。
- **1 或 2**：把错误原样告诉用户，然后停止。不要改用别的宿主或别的会话重试。

## 第三步：分类

清单里每个候选有 `id`、`path`、`kind`（file / dir）、`size`、`files`（目录里的文件数）、`created`、`sources`（`write`：写文件工具；`command`：命令行里出现的路径；`output`：命令输出里出现的路径；`scan`：时间扫描）、`evidence`（相关的工具调用片段）和 `group`（同一个依赖目录下的候选有相同的 group）。

给每个候选定一个建议，并写一句理由：

- **建议删除**：为完成任务临时下载的安装包和压缩包、解压出来的目录、克隆来参考的仓库、为验证而写的测试脚手架、探针脚本、日志、截图、只为一次性实验装的依赖目录、scratchpad。
- **建议保留**：用户要求产出的东西（文档、代码、报告、导出文件）、用户在对话里点名过的文件、AI 回复里作为最终结果交给用户的文件、用户项目自己要继续用的依赖目录。
- `sources` 只有 `scan` 的候选没有会话记录作依据，可能是同一时间别的程序建的，默认建议保留；只有明显属于这次任务时（比如就在项目里、名字和会话里跑过的命令对得上）才建议删除。
- 拿不准就建议保留。判断时只看路径、`evidence` 和对话内容，不要打开大文件或二进制文件。

## 第四步：确认

先列一张表，「建议删除」在前、「建议保留」在后，同一个 `group` 的候选放在一起：

| 编号 | 建议 | 路径 | 大小 | 来源 | 理由 |
|---|---|---|---|---|---|

编号就用候选的 `id`。表下面用一行说明 `excluded` 里各类被排除的数量：`preexisting`（会话前就存在）、`later`（会话结束后才出现）、`gitTracked`（被 git 跟踪）、`edited`（会话里被编辑过或标为更新）、`protected`（受保护目录）、`link`（链接）、`missing`（记录里提到但已经不存在）。

然后用提问工具问一次：

- 删除全部「建议删除」项（推荐）
- 删除「建议删除」项，但排除我指定的编号（用户在「其他」里写编号；也可以写要额外删除的「建议保留」编号）
- 取消

用户选了取消，就结束，不删任何文件。

## 第五步：移到回收站

把用户最终确认要删的编号交给脚本，编号用逗号分隔，连续的可以写成 `5-8`：

```powershell
node '<skill-dir>/scripts/session-cleanup.mjs' apply --plan '<清单文件>' --ids '<编号>'
```

在 Codex 里，回收站和工作区外的文件都在沙箱可写范围之外，会被沙箱拦住；按 Codex 的审批流程申请提权后重跑这条命令。

按退出码处理：

- **0**：全部移进了回收站（Windows）或废纸篓（macOS）。告诉用户移走了几项、共多大，以及去哪里恢复。
- **4**：部分完成。逐条转述被跳过的编号和原因，其余照 0 汇报。
- **3**：回收站或废纸篓不可用，一个文件都没删。把原因告诉用户，然后停止。**不要改用任何删除命令。**
- **1 或 2**：把错误原样告诉用户。

## 脚本保证的规则

下面这些规则由脚本执行，你不需要手工处理，回答用户的疑问时以此为准：

- **找候选**：
  - 会话记录：写文件工具写过的文件；命令行里出现的路径（下载、解压、clone、重定向、建目录等命令的输出位置，包括 URL 推出的默认文件名）；命令输出里出现的绝对路径（比如 `mktemp` 建的目录）。子代理的会话记录一起分析。
  - 时间扫描：工作目录整个扫一遍；会话记录里出现过的其他目录只看第一层。
  - 只收会话时间窗口内新建的文件：从第一条记录前 5 秒到最后一次活动后 2 分钟，按创建时间判断，不看修改时间。会话期间新建的目录合并成一条；目录里只要有窗口外建的文件，就不合并。
- **永远不进候选**：
  - 会话开始前就存在的文件，即使这次被覆盖或修改过；会话里被编辑工具改过、或被写工具标为更新的文件；先被读过、后来才写入的文件。
  - 会话结束后才出现的文件。清理更早的会话时，会话结束后别的程序写出的文件不算这次会话的。
  - 工作目录所在仓库里被 git 跟踪的文件，即使这个仓库是这次会话里 `git init` 的。其他在会话期间新建的仓库（比如新克隆的）本身就是下载的东西，不受这条保护。
  - 各 agent 的配置和会话记录目录（`~/.claude`、`~/.codex`、`~/.pi`、`~/.dsh`、`~/.agents`）、用户主目录、系统临时目录本身、工作目录本身及其上级、系统目录。Claude Code 的临时目录 `<系统临时目录>/claude/<项目哈希>/<会话ID>/` 里只有 `scratchpad` 能进候选：上面几层由多个会话共用，`tasks`、`started` 由 Claude Code 自己管理，运行中的会话还占用着。
  - 符号链接，以及含有指向自身之外的链接的目录。
- **执行前再核对一次**：路径还在、创建时间和扫描时一致、仍然不受保护。任何一条不符就跳过这一项。
- **删除方式**：
  - Windows 用系统回收站，可以撤销。只处理本地固定磁盘上的文件，U 盘和网络盘没有回收站，直接跳过。文件大到放不进回收站、需要永久删除时，Windows 会弹窗警告，用户可以取消。执行后逐项核对确实进了回收站。
  - macOS 用系统自带的 `trash` 命令（macOS 15 起才有），没有时通过 Finder 移到废纸篓。
  - 两种方式都不可用时直接停止，绝不永久删除。
- **不处理**：查不到会话记录的历史文件，以及 npm、pip、playwright 这类全局缓存。
