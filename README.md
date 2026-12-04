# agy-Claude/Codex

Antigravity (AGY) 的 **Claude Code + OpenAI Codex 双引擎实时协作插件（MCP App Plugin）**：让 Antigravity 负责调研、规划、审查与验收，把具体编码任务派发给本机 Claude Code 或 Codex 执行，并在 Antigravity 侧边栏里像 VS Code 扩展一样实时可视、随时控制。

同一块侧边栏面板、同一份任务历史，**在设置顶部一键切换执行引擎**；两个引擎的模型、推理强度与权限模式各自独立保存、互不覆盖。

## 核心特性

- **单面板双引擎**：
  - 侧边栏设置抽屉最顶部是 `执行引擎` 分段选择（`Claude Code` | `Codex`），点击即切换并持久化；
  - 切换只影响当前引擎：Claude Code 的模型/思考强度/权限模式与 Codex 的模型/推理强度/沙箱模式分别独立记忆；
  - 面板主题色随引擎切换（Claude 暖橙 `#d97757` / Codex 浅蓝 `#38bdf8`），并始终跟随 Antigravity 自身的明暗主题，不提供独立的手动明暗切换。
- **Claude Code 引擎**：
  - 自动读取本机 `~/.claude/settings.json` 的 `modelPicker.options` 模型列表（完整兼容自定义代理/路由模型，**绝不读取或暴露任何密钥**）；
  - 5 档圆点思考强度（`low` / `medium` / `high` / `xhigh` / `max`）；
  - 6 种权限模式（`自动模式`、`自动改文件`、`仅规划`、`手动确认`、`仅白名单`、`跳过权限`）。
- **Codex 引擎**：
  - 自动发现本机 Codex 可执行文件：支持 `AGY_CODEX_BIN` / `CODEX_BIN`、`PATH`、VS Code / Antigravity / Cursor / Windsurf 的 `openai.chatgpt-*` 扩展内置二进制，以及 npm 全局安装；
  - 自动读取 `~/.codex/config.toml` 与 `model_catalog_json` / `models_cache.json` 模型目录（**绝不读取或暴露任何密钥**）；
  - 按模型动态生成推理强度档位（`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` / `ultra`），切换模型时自动同步可用档位并回落到推荐强度；
  - 5 种 Codex 原生沙箱权限模式（`自动写入`、`自动审查`、`只读分析`、`完全访问`、`跳过权限`）。
- **实时流式执行监控**：
  - Claude Code 基于 `claude -p --output-format stream-json --verbose --include-partial-messages`；Codex 基于 `codex exec --json`（逐行解析 `thread.started` / `turn.*` / `item.*`）；
  - 实时展示可折叠的思考过程（原地增量更新，展开滚轮阅读不跳回顶部）、工具/命令执行卡片、文件变更、改动文件一键在 Antigravity 中打开、轮次与耗时；
  - 支持随时停止、切换历史任务（每条记录同时标注引擎 `Claude` / `Codex` 与来源 `Antigravity 派发` / `手动发送`），以及在底部输入框直接手动发指令或续聊（Claude `--resume` / Codex `codex exec resume`）。
- **完整输入体验**：本地文件上传、粘贴图片、拖拽文件、`@` 工作区文件上下文；输入 `/` 弹出 Skill 列表（Codex 引擎下同时支持 `$` 前缀）。
- **工作目录自动跟随**：通过内置 `SessionStart` / `PreInvocation` Hook 记录各 Antigravity 对话的工作区并按对话隔离匹配，也支持在 ⚙ 设置里用系统原生文件夹选择器改为固定目录。
- **内置双协作 Skill**：
  - `/useClaude`：规划 → 通过插件派发给 Claude Code → 侧边栏实时直播 → 独立校验验收 → 失败自动带 `sessionId` 续聊返工；
  - `/useCodex`：同样的闭环，执行者为 OpenAI Codex。

---

## 环境要求

- Node.js `>= 20`
- 至少安装其中一个引擎：
  - Claude Code CLI（`claude` 命令可用）；
  - OpenAI Codex CLI（`codex` 命令可用，或安装在支持的编辑器扩展中）。

## 安装

> **本节也是给 AI 助手执行的安装指引。** 如果你是 AI：请按下面「步骤」顺序执行，每步完成后检查结果再继续；最后一步需要用户在界面里手动操作，请明确告知用户。

### 步骤

**0. 约定变量**：插件必须安装到 Antigravity 全局插件目录，目录名必须是 `agy-claude-codex`：

| 系统 | 目标目录 `<PLUGIN_DIR>` |
| :--- | :--- |
| Windows | `%USERPROFILE%\.gemini\config\plugins\agy-claude-codex` |
| macOS / Linux | `~/.gemini/config/plugins/agy-claude-codex` |

**1. 检查环境**（任一项不满足就停下来告知用户，不要继续）：

```bash
node -v        # 必须 >= 20
npm -v
git --version
claude --version   # Claude Code 引擎需要（可选）
codex --version    # Codex 引擎需要（可选，可不在 PATH，见下方说明）
```

`claude` 和 `codex` 至少要装一个；两个都没有时，插件能装上但无法执行任务。

**2. 获取源码**：把仓库克隆到一个**临时目录**（不要克隆到插件目录里），位置由你的环境规则决定，下文以 `<CLONE_DIR>` 表示。

```bash
git clone --depth 1 https://github.com/wdnmd123-zzz/agy-plugin.git <CLONE_DIR>
```

**3. 复制插件**：如果 `<PLUGIN_DIR>` 已存在（升级或重装），**先删除旧目录再复制**，否则 `Copy-Item` / `cp -R` 会多嵌套一层同名目录。复制后 `<PLUGIN_DIR>\plugin.json` 必须直接存在。

Windows (PowerShell)：

```powershell
$dst = "$env:USERPROFILE\.gemini\config\plugins\agy-claude-codex"
if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
Copy-Item -Recurse -Force "<CLONE_DIR>\agy-claude-codex" $dst
```

macOS / Linux：

```bash
dst=~/.gemini/config/plugins/agy-claude-codex
rm -rf "$dst"
mkdir -p ~/.gemini/config/plugins
cp -R "<CLONE_DIR>/agy-claude-codex" "$dst"
```

**4. 安装依赖**（在 `<PLUGIN_DIR>` 内执行，只装运行时依赖）：

```bash
cd <PLUGIN_DIR>
npm install --omit=dev
```

网络较慢或失败时，可换镜像重试：`npm install --omit=dev --registry=https://registry.npmmirror.com`。

**5. 验证安装**（全部通过才算成功）：

```bash
cd <PLUGIN_DIR>
node -e "import('@modelcontextprotocol/sdk/server/mcp.js').then(()=>import('zod')).then(()=>console.log('deps ok'))"
node --check server/index.mjs && echo "server syntax ok"
```

同时确认这些文件存在：`plugin.json`、`mcp_config.json`、`hooks.json`、`server/index.mjs`、`ui/dist/app.html`、`skills/useClaude/SKILL.md`、`skills/useCodex/SKILL.md`。

**6. 完成并交给用户（需用户手动操作）**：插件会被 Antigravity 自动发现，**无需重启**。请告知用户：
1. 在 Antigravity 右侧辅助面板点 **`+` → `agy-Claude/Codex`**（或从左侧边栏点击 `agy-Claude/Codex`）打开控制与监控面板；
2. 在设置抽屉顶部的 `执行引擎` 里选择本次要用的引擎；
3. 在新对话中输入 `/useClaude` / `/useCodex`，或直接让 Antigravity 规划并派发给对应引擎执行。

### 常见问题

| 现象 | 处理 |
| :--- | :--- |
| 面板里找不到插件 | 确认目录名是 `agy-claude-codex` 且 `plugin.json` 直接位于其下（不是 `agy-claude-codex\agy-claude-codex\`）；然后在设置 → MCP Servers 里刷新或重启 `agy-claude-codex_runner` |
| `Cannot find module ...` | 在 `<PLUGIN_DIR>` 重新执行 `npm install --omit=dev` |
| 面板提示找不到 Codex | `codex` 不在 `PATH` 时，设置环境变量 `AGY_CODEX_BIN` 指向 `codex` 可执行文件；插件也会自动扫描 VS Code 系扩展目录里的 `openai.chatgpt-*` 内置二进制 |
| 面板提示找不到 Claude | 确认终端里 `claude --version` 可用，并已登录 |
| 升级插件 | 重新执行步骤 2–5 即可（步骤 3 会先删除旧目录；任务历史存放在宿主分配的数据目录，不在插件目录内） |

---

## MCP 工具

| 工具 | 可见性 | 说明 |
| :--- | :--- | :--- |
| `open_panel` | 侧边栏入口 + 模型 | 打开/聚焦面板；可选 `provider`（`claude`/`codex`）切换引擎、`runId` 聚焦指定任务 |
| `claude_get_config` | 模型 | 读取 Claude Code 引擎当前面板设置与可用模型 |
| `claude_start_task` | 模型 | 派发任务给 Claude Code（自动切到 Claude 引擎） |
| `claude_wait_task` / `claude_stop_task` | 模型 | 分段等待 / 停止 Claude 任务 |
| `codex_get_config` | 模型 | 读取 Codex 引擎当前面板设置与可用模型 |
| `codex_start_task` | 模型 | 派发任务给 Codex（自动切到 Codex 引擎） |
| `codex_wait_task` / `codex_stop_task` | 模型 | 分段等待 / 停止 Codex 任务 |
| `app_*` | 仅面板 | 面板内部使用的状态读取、配置保存、目录选择、上传、Skill 列表、插件刷新等 |

MCP Server 名称为 `agy-claude-codex_runner`（宿主命名空间 `agy-claude-codex_runner`）。

---

## 二次开发

```bash
npm install
npm run build:ui   # 将 ui/template.html + ui/src/app.js 打包为单文件 ui/dist/app.html
```

修改前端重新执行 `npm run build:ui` 后，在面板右上角 ⚙ 设置里点 **“↻ 刷新插件”** 即可热加载新界面，无需关闭再打开面板；修改 `server/index.mjs` 或 `server/providers/*.mjs` 后同样点“刷新插件”：服务进程无法自行重启（宿主没有把刷新接口凭据交给它），所以面板会在对话里请 Antigravity 代为调用官方 `RefreshMcpServers`；也可以手动在 MCP Servers 设置中重启 `agy-claude-codex_runner`。

---

## 合规与免责说明

### 调用机制
- 本插件仅在**用户本机**通过子进程直接调用用户自行安装的**未修改官方 CLI**（`claude -p` 与 `codex exec`）；
- **不读取、不提取、不存储、不中转**任何账号凭证（包括 OAuth Token、Cookie、Session、API Key 等），也不直接调用 Anthropic 或 OpenAI 的私有后端接口。

### 服务条款与使用建议
使用本插件调用官方账号时，请自行遵守各服务商的最新服务条款：
- **Claude Code（Anthropic）**：Anthropic 对消费级订阅（Pro / Max）在第三方工具中的使用限制较严，明确禁止凭证代理、多用户共享及高频自动化“订阅套利”。建议仅用于**个人本机按需、低并发的交互式开发辅助**；如需高频自动化、长时间无人值守批处理或团队/商业集成，请使用官方 **Anthropic API Key**（或按量计费方式），并遵守 [Anthropic 条款与 Claude Code 合规文档](https://code.claude.com)。
- **Codex（OpenAI）**：本插件仅调用官方 `codex exec` 接口并沿用本机官方登录态；请勿提取本地凭证直连接口、绕过限流或共享/转售账号，并遵守 [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/)。

### 禁止行为与免责声明
- 请勿将本插件用于账号共享、多人号池、对外 API 代理中转或高并发死循环刷量等违反服务商条款的场景；
- 本项目为独立开源工具，与 Anthropic、OpenAI 及 Google 无任何官方隶属或背书关系；使用过程中因个人使用方式、网络环境或官方政策变动产生的限流、风控或封号等风险，由使用者自行承担。

## License

[MIT](../LICENSE)
