# agy-Claude/Codex

Antigravity (AGY) 的 **Claude Code + OpenAI Codex 双引擎实时协作插件**：让 Antigravity 负责调研、规划、审查与验收，把具体编码任务派发给本机 Claude Code 或 Codex 执行，并在 Antigravity 侧边栏里像 VS Code 扩展一样实时可视、随时控制。

右侧面板采用 **Antigravity 本机 Sidecar UI**：由 `sidecars/agy_claude_codex/server.mjs` 在 `127.0.0.1` 上直接提供页面与 API，不经过远程 `*.scf.usercontent.goog/shim.html` 沙箱，因此秒开、无外网白屏；MCP Server（`agy-claude-codex_runner`）只保留 9 个模型工具，并把调用桥接给同一个本机引擎，保证模型派发与面板实时流式体验完全一致。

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
  - 按模型动态生成推理强度滑块档位（`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` / `ultra`），并在滑块下方提供独立的 `Persistent` 持续模式与 `1.5x` 快速模式（`service_tier="fast"`）开关，切换模型时自动同步可用档位并回落到推荐强度；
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
- **GitHub 入口与 Release 自动更新**：设置抽屉顶栏提供 GitHub 仓库直达图标；`main` 每次更新会自动打包发布最新 GitHub Release，面板内支持开关「有新版本时提示更新」、检查更新并通过 Release 校验一键升级重启。

---

## 环境要求

- Node.js `>= 20`
- 至少安装其中一个引擎：
  - Claude Code CLI（`claude` 命令可用）；
  - OpenAI Codex CLI（`codex` 命令可用，或安装在支持的编辑器扩展中）。

## 安装

> [!WARNING]
> **非 Antigravity (AGY) 环境安装必须重启 Antigravity！**
> - 本插件的右侧面板由本机 Sidecar（`sidecars/agy_claude_codex/`）提供，模型工具由后端 MCP Server（`agy-claude-codex_runner`）桥接；运行中的 Antigravity 不会自动拉起手动拷入目录的新 Sidecar / MCP 服务。
> - **只要不是在 Antigravity 自身对话内安装**（例如使用 **Claude Code、OpenAI Codex、Cursor、Windsurf、VS Code 或本机外部终端**执行安装），安装完成后**必须完全退出并重启 Antigravity** 才能生效。
> - 在非 AGY 环境下安装后，**切勿只按 `Ctrl + R` / `Cmd + R` 重载页面或开关插件**：仅重载页面不会启动后端 MCP 服务，会导致「自定义 → 已安装」里能看到插件，但 MCP 标签页一直卡在 `Starting...` 转圈且右侧插件栏不出现。
> - **唯一免重启条件**：在 Antigravity 自身对话内安装，且下方**步骤 5 实际输出 `HOT_RELOAD_OK`**（此时只需按 `Ctrl + R` / `Cmd + R` 重载窗口同步前端缓存即可）。

> **给 AI 助手的执行规范**：请按下面「步骤」顺序执行，每步检查结果再继续；插件已内置零依赖产物，**安装时无需执行 `npm install`**。执行完步骤 5 后，**仅当终端真实输出 `HOT_RELOAD_OK` 时**才按步骤 6 的「重载窗口」分支回复；若输出 `EXTERNAL_SHELL`、环境变量缺失或未成功执行步骤 5，**必须明确警告并要求用户完全退出并重启 Antigravity**。

### 步骤

**0. 约定变量**：插件必须安装到 Antigravity 全局插件目录，目录名必须是 `agy-claude-codex`：

| 系统 | 目标目录 `<PLUGIN_DIR>` |
| :--- | :--- |
| Windows | `%USERPROFILE%\.gemini\config\plugins\agy-claude-codex` |
| macOS / Linux | `~/.gemini/config/plugins/agy-claude-codex` |

**1. 检查环境**（任一项不满足就停下来告知用户，不要继续）：

```bash
node -v        # 必须 >= 20
tar --version  # Windows 10/11、macOS、Linux 均自带
claude --version   # Claude Code 引擎需要（可选）
codex --version    # Codex 引擎需要（可选，可不在 PATH，见下方说明）
```

`claude` 和 `codex` 至少要装一个；两个都没有时，插件能装上但无法执行任务。安装全程直接拉取 GitHub Release 预构建包，**无需安装 `git` 或执行 `npm install`**。

**2. 下载最新 Release 安装包**：把最新 Release 压缩包下载到一个**临时路径**（不要直接下载到插件目录里），位置由你的环境规则决定，下文以 `<ARCHIVE_PATH>` 表示（如 `.../agy-claude-codex.tar.gz`）。

```bash
curl -fsSL -o "<ARCHIVE_PATH>" https://github.com/wdnmd123-zzz/agy-claude-codex/releases/latest/download/agy-claude-codex.tar.gz
```

> 手动安装也可前往 [GitHub Releases](https://github.com/wdnmd123-zzz/agy-claude-codex/releases/latest) 直接下载 `agy-claude-codex.tar.gz` 或 `agy-claude-codex.zip`。

**3. 解压安装到插件目录**：清空目标目录内容后再把 Release 压缩包直接解压进去（Release 包根目录直接是插件文件并内置版本记录，不含 `.git` / `.github`；Windows 下运行中的 MCP 进程可能占用 `<PLUGIN_DIR>` 本身作为 `cwd`，直接删内容再解压可避免目录被占用报错或意外多嵌套一层目录）。解压后 `<PLUGIN_DIR>\plugin.json` 必须直接存在。

Windows (PowerShell)：

```powershell
$dst = "$env:USERPROFILE\.gemini\config\plugins\agy-claude-codex"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Get-ChildItem -Path $dst -Force | Remove-Item -Recurse -Force
tar -xzf "<ARCHIVE_PATH>" -C $dst
```

macOS / Linux：

```bash
dst=~/.gemini/config/plugins/agy-claude-codex
mkdir -p "$dst"
rm -rf "$dst"/* "$dst"/.[!.]* 2>/dev/null || true
tar -xzf "<ARCHIVE_PATH>" -C "$dst"
```

**4. 验证安装**（全部通过才算成功）：

```bash
cd <PLUGIN_DIR>
node --check server/dist/index.mjs && node --check server/updater.mjs && echo "server bundle ok"
```

同时确认这些文件存在：`plugin.json`、`mcp_config.json`、`hooks.json`、`server/updater.mjs`、`server/dist/index.mjs`、`ui/dist/app.html`、`sidecars/agy_claude_codex/sidecar.json`、`sidecars/agy_claude_codex/server.mjs`、`skills/useClaude/SKILL.md`、`skills/useCodex/SKILL.md`。

**5. 触发 Antigravity 热加载（区分 Antigravity 内 / 外部终端）**：

本插件的右侧面板入口由本机 Sidecar 提供，模型工具由后端 MCP Server（`agy-claude-codex_runner`）桥接，前端列表与图标则由窗口缓存维护——**三者缺一不可**。运行下方对应平台的命令，观察输出是 `HOT_RELOAD_OK` 还是 `EXTERNAL_SHELL`：

Windows (PowerShell)：

```powershell
if ($env:ANTIGRAVITY_LS_ADDRESS -and $env:ANTIGRAVITY_CSRF_TOKEN) {
  $h = @{ 'Content-Type' = 'application/json'; 'x-codeium-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN }
  Invoke-RestMethod -Method Post -Uri "http://$($env:ANTIGRAVITY_LS_ADDRESS)/exa.language_server_pb.LanguageServerService/RefreshMcpServers" -Headers $h -Body '{}' | Out-Null
  Start-Sleep -Seconds 2
  $st = Invoke-RestMethod -Method Post -Uri "http://$($env:ANTIGRAVITY_LS_ADDRESS)/exa.language_server_pb.LanguageServerService/GetMcpServerStates" -Headers $h -Body '{}'
  $srv = $st.states | Where-Object { $_.spec.serverName -eq 'agy-claude-codex_runner' }
  if ($srv -and $srv.status -eq 'MCP_SERVER_STATUS_READY') {
    Write-Host "HOT_RELOAD_OK (tools=$($srv.tools.Count))"
  } else {
    Write-Host "HOT_RELOAD_FAILED: status=$($srv.status) error=$($srv.error)"
    exit 1
  }
} else {
  Write-Host "EXTERNAL_SHELL: 未检测到 Antigravity 会话环境变量，无法自动拉起 MCP 服务；请告知用户直接重启 Antigravity 生效。"
}
```

macOS / Linux：

```bash
if [ -n "$ANTIGRAVITY_LS_ADDRESS" ] && [ -n "$ANTIGRAVITY_CSRF_TOKEN" ]; then
  curl -sf -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" \
    -H "Content-Type: application/json" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{}' >/dev/null
  sleep 2
  curl -sf -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/GetMcpServerStates" \
    -H "Content-Type: application/json" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{}' | node -e '
      const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const srv = (data.states || []).find((s) => s.spec?.serverName === "agy-claude-codex_runner");
      if (srv && srv.status === "MCP_SERVER_STATUS_READY") {
        console.log(`HOT_RELOAD_OK (tools=${(srv.tools || []).length})`);
      } else {
        console.log(`HOT_RELOAD_FAILED: status=${srv?.status} error=${srv?.error}`);
        process.exit(1);
      }
    '
else
  echo "EXTERNAL_SHELL: 未检测到 Antigravity 会话环境变量，无法自动拉起 MCP 服务；请告知用户直接重启 Antigravity 生效。"
fi
```

**6. 完成并交给用户（严格按步骤 5 的真实输出二选一）**：

- **仅当步骤 5 真实输出 `HOT_RELOAD_OK`（Antigravity 自身会话内安装）**：后端 MCP 服务已热拉起并就绪，**无需退出重启软件**。请告知用户（可附上 `[agy-Claude/Codex](customization://agy-claude-codex)` 管理链接）：
  1. **重载窗口**：按 **`Ctrl + R`**（Windows / Linux）或 **`Cmd + R`**（macOS）刷新前端插件列表与图标缓存；
  2. 在 Antigravity 右侧辅助面板点 **`+` → `插件` → `agy-Claude/Codex`**（或从左侧边栏 **Plugins** 点击 `agy-Claude/Codex`）打开控制与监控面板；
  3. 在设置抽屉顶部的 `执行引擎` 里选择本次要用的引擎，并在新对话中使用 `/useClaude` 或 `/useCodex`。

- **其余所有情况（步骤 5 输出 `EXTERNAL_SHELL`、使用非 Antigravity 的 AI/终端安装、或步骤 5 未返回 `HOT_RELOAD_OK`）**：运行中的 Antigravity 后端尚未拉起新的 MCP 服务。**严禁仅提示用户按 `Ctrl + R` / `Cmd + R` 重载窗口或去开关插件**（否则 MCP 标签页会一直 `Starting...` 转圈且右侧插件栏不出现）。请明确告知用户：
  1. **必须完全退出并重启 Antigravity**（重启时后端会自动扫描并拉起 `agy-claude-codex_runner`，同步图标与面板入口）；
  2. 重启后从右侧辅助面板 **`+` → `插件` → `agy-Claude/Codex`**（或左侧边栏 **Plugins**）打开面板，选择引擎并在新对话中使用 `/useClaude` 或 `/useCodex`。

### 常见问题

| 现象 | 处理 |
| :--- | :--- |
| MCP 标签页一直显示 `Starting...` 转圈，或「已安装」里有但右侧插件栏没有 | 属于首次手动复制进插件目录后，后端 MCP 管理器尚未拉起该服务（并非插件卡死，常见于外部 AI / 外部终端安装或未跑步骤 5）。**直接重启 Antigravity** 即可恢复正常 |
| 右侧菜单无图标，或「自定义 → 已安装」里没有 | 后端已加载但前端插件列表仍为旧缓存；按 **`Ctrl + R`**（macOS 为 **`Cmd + R`**）重载窗口即可同步显示，无需重启整个软件 |
| 两边都找不到插件 | 确认目录名是 `agy-claude-codex` 且 `plugin.json` 直接位于其下（不是 `agy-claude-codex\agy-claude-codex\`），且 `server/dist/index.mjs` 存在 |
| 缺少 `server/dist/index.mjs` | 说明使用了未构建的源码目录；在插件目录执行 `npm install && npm run build` 即可生成 |
| 面板提示找不到 Codex | `codex` 不在 `PATH` 时，设置环境变量 `AGY_CODEX_BIN` 指向 `codex` 可执行文件；插件也会自动扫描 VS Code 系扩展目录里的 `openai.chatgpt-*` 内置二进制 |
| 面板提示找不到 Claude | 确认终端里 `claude --version` 可用，并已登录 |
| 升级 / 卸载重装插件 | **升级**：直接在面板右上角 **⚙ 设置 → 检查更新 / 立即更新** 即可自动下载最新 GitHub Release、校验 SHA-256 并热重启应用；**重装**：重新执行步骤 2–5 即可。任务历史、上传附件与双引擎配置持久化保存在 `~/.gemini/config/agy-claude-codex/`（不在插件目录或宿主 `plugin_data` 内），升级或卸载重装均不会丢失（从旧版升级首次启动时会自动迁移原有 `plugin_data` 记录） |

---

## MCP 工具

| 工具 | 可见性 | 说明 |
| :--- | :--- | :--- |
| `open_panel` | 模型 | 同步并聚焦已打开的本机 Sidecar 面板；可选 `provider`（`claude`/`codex`）切换引擎、`runId` 聚焦指定任务 |
| `claude_get_config` | 模型 | 读取 Claude Code 引擎当前面板设置与可用模型 |
| `claude_start_task` | 模型 | 派发任务给 Claude Code（自动切到 Claude 引擎） |
| `claude_wait_task` / `claude_stop_task` | 模型 | 分段等待 / 停止 Claude 任务 |
| `codex_get_config` | 模型 | 读取 Codex 引擎当前面板设置与可用模型 |
| `codex_start_task` | 模型 | 派发任务给 Codex（自动切到 Codex 引擎） |
| `codex_wait_task` / `codex_stop_task` | 模型 | 分段等待 / 停止 Codex 任务 |
| `app_*` | 仅面板 | 面板内部使用的状态读取、配置保存、目录选择、上传、Skill 列表、插件刷新、GitHub 跳转与 Release 检查/更新等 |

MCP Server 名称为 `agy-claude-codex_runner`（宿主命名空间 `agy-claude-codex_runner`）。

---

## 二次开发

```bash
npm install
npm run build         # 同时打包前端 ui/dist/app.html 与零依赖服务端 server/dist/index.mjs
npm run build:ui      # 仅将 ui/template.html + ui/src/app.js 打包为单文件 ui/dist/app.html
npm run build:server  # 仅将 server/index.mjs + server/core.mjs + providers 打包为零依赖单文件 server/dist/index.mjs
```

共享业务核心位于 `server/core.mjs`，由 MCP 桥接进程与 Sidecar 进程共同复用。修改前端后执行 `npm run build:ui`，在面板 ⚙ 设置里点 **“↻ 刷新插件”** 会直接 `location.reload()` 秒级应用；修改 `server/core.mjs`、`server/index.mjs`、`server/providers/*.mjs` 或 `sidecars/agy_claude_codex/server.mjs` 后执行 `npm run build`，再点“刷新插件”：Sidecar 会先请宿主 `RefreshMcpServers`，随后自行退出并由 `restart_policy: "always"` 重新拉起。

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
- 
## 社区
欢迎到 [LINUX DO](https://linux.do/) 社区交流使用体验、反馈问题和分享配置。

## License

[MIT](./LICENSE)
