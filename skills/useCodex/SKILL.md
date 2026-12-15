---
name: useCodex
description: >-
  当用户要求由 Antigravity (agy) 负责调研、规划、审查与验收，并把具体编码/执行任务派发给本机 OpenAI Codex 完成时使用
  （包括用户显式调用 /useCodex，或说“你规划，让 Codex 执行”“交给 Codex 做”）。
  优先通过 agy-Claude/Codex 插件的 MCP 工具派发，自动沿用用户在侧边栏 Codex 引擎下选中的模型、推理强度与沙箱权限模式，并让执行过程实时可见。
metadata:
  logo: logo.svg
---

# useCodex — Antigravity 规划验收 + Codex 执行协作规范

本 Skill 定义了 **Antigravity (agy) 作为主控规划与验收者、本机 OpenAI Codex 作为执行者** 的标准协作闭环。
`agy-Claude/Codex` 是一个双引擎插件（Claude Code / Codex），本 Skill 只使用其中的 **Codex** 引擎，不会改动 Claude Code 引擎的配置。

## 1. 职责分工
- **Antigravity (agy)**：读代码/查环境、拆解需求、明确修改边界与验收标准、编写结构化任务单、审查产出（`git diff` / 校验 / 测试 / 视觉核验）、决定是否返工。
- **Codex**：按照任务单执行具体的多文件编写、重构、脚本运行与局部调试。

## 2. 执行前准备（规划阶段）
1. 先阅读相关文件，摸清上下文与约束，**不要把模糊的一句话直接转发给 Codex**。
2. 若需求复杂或存在关键设计分歧，先简要列出方案与用户确认；若需求明确或用户要求全自动执行，直接进入派发。
3. 编写清晰的任务指令（`prompt`），至少包含：
   - **目标与改动范围**：明确需要新增/修改的文件路径；
   - **技术与风格约束**：接口签名、坐标/架构要求、不可改动范围；
   - **验收标准**：明确“做到什么算完成”（语法校验、单测通过、无多余残留文件等）。

## 3. 派发给 Codex（优先走 `agy-claude-codex_runner` 插件）

当 `agy-claude-codex_runner` MCP Server 可用时，**必须通过插件工具调用**，不要绕过插件直接运行裸 CLI（否则侧边栏看不到实时过程，也不会同步面板设置）。

> **防误判提示**：`agy-claude-codex_runner` 通常为 **Lazy 懒加载** MCP，不会直接出现在 Eager 工具声明中；**严禁仅凭 Eager 工具列表判断其不可用**，必须先检查 `<mcp_servers>` 的 Lazy 清单或直接试调 `call_mcp_tool`，仅在实际调用失败确认不可用时才允许回退裸 CLI。

1. **查看当前 Codex 面板设置（按需）**：
   - 调用 `call_mcp_tool(ServerName="agy-claude-codex_runner", ToolName="codex_get_config", Arguments={})` 查看用户在 `agy-Claude/Codex` 侧边栏 **Codex 引擎**下选中的 `model`、`effort`、`permissionMode` 和 `defaultCwd`。
2. **启动任务**：
   - 调用 `call_mcp_tool(ServerName="agy-claude-codex_runner", ToolName="codex_start_task", Arguments={...})`：
     - `prompt`：完整的结构化任务单；
     - `title`：简洁中文标题（用于侧边栏历史列表展示）；
     - `cwd`：目标项目/工作区绝对路径；
     - `resumeSessionId`：仅返工或续聊时传入上一次的 `sessionId`；
     - **不要主动传 `model` / `effort` / `permissionMode`**，除非用户本次明确口头要求临时覆盖——这样会自动沿用用户在 Codex 引擎下的实时选择。
   - `codex_start_task` 会自动把侧边栏切到 Codex 引擎，便于用户立刻看到执行过程。
3. **同步并聚焦侧边栏（让用户实时可见）**：
   - 拿到 `runId` 后，顺手调用一次 `open_panel(provider="codex", runId=runId)`：右侧 `agy-Claude/Codex` 面板已打开时，会立即切到 Codex 引擎并聚焦该任务（面板为本机 Sidecar 直连，可秒级同步）；未打开时先提示用户从右侧 `+ → 插件` 打开。
   - 快捷入口：[agy-Claude/Codex](sidecar://agy-claude-codex/agy_claude_codex/)
4. **等待完成（防超时分段等待）**：
   - 循环调用 `codex_wait_task(runId=runId)`（**不要传 `timeoutSec`**，等待间隔由面板设置「Antigravity 读取间隔」控制，5～120 秒、默认 45 秒；任务提前完成会立即返回）。
   - 若返回 `status === "running"`，用 1 句中文简报当前进度（如轮次、最新执行的工具）后继续调用 `codex_wait_task(runId=runId)`，直到状态变为 `completed`、`failed` 或 `stopped`。
   - 如用户要求中止，调用 `codex_stop_task(runId=runId)`。

### 兜底方案（仅当 `agy-claude-codex_runner` 实际不可用时）
**仅在**核对 `<mcp_servers>` Lazy 清单并实际试调 `call_mcp_tool(ServerName="agy-claude-codex_runner", ...)` 确认失败后，才允许回退至本机 CLI（切勿仅因未出现在 Eager 工具列表就直接回退）：
- 在 Windows PowerShell 中务必先设置 UTF-8 编码避免中文乱码：
  ```powershell
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
  ```
- 将任务单写入 scratch 目录文件，通过 stdin 管道传入：
  ```powershell
  Get-Content -Raw -Encoding UTF8 .\task.md | codex exec --json -s workspace-write --skip-git-repo-check -
  ```
  `-` 表示从 stdin 读取指令，既避免 3 秒 stdin 等待，也避免引号转义问题。
- 续聊时使用 `codex exec resume --json --skip-git-repo-check <sessionId> -`（`resume` 不接受 `-C` / `-s` / `--add-dir` / `--approve-for-me`，权限需通过 `-c sandbox_mode="..."` 等配置覆盖表达）。

## 4. 独立验收与返工闭环（必须执行）
Codex 返回 `completed` 后，**不能直接轻信其口头汇报**，agy 必须独立核验：
1. 检查 `modifiedFiles`、`git status` / `git diff`，确认无范围外改动或临时文件残留；
2. 针对产出执行对应验证（运行测试/类型检查/构建命令；若是 SVG 或前端页面，必要时渲染或检查代码合法性）；
3. **返工机制**：若验证未通过或有细节偏差，汇总具体报错/问题点，使用上一次返回的 `sessionId` 再次调用 `codex_start_task(..., resumeSessionId=sessionId)` 在原上下文中精准修复，再重新验收，直至通过。

## 5. 向用户交付
验收全部通过后，简明汇报：
- 改动的文件清单（附可点击 `file://` 链接）；
- 本次验收做了哪些检查及结果；
- 关键执行信息（所用引擎、模型、轮次、耗时及可续聊的 `sessionId`）。
