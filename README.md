# 运行时插件 · Pi、Codex、Claude Code 与 dsh

Precinct 系列组件之一，总览与跨项目协议见 [precinct-charter](https://github.com/yiyiSmallti/precinct-charter)（[ADR 0007](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0007-plugin-runtimes-pi-and-codex.md)）。

本仓库构建 Alcove 个人工作区的四个运行时插件，适用于 macOS arm64/Intel 与 Windows x64。运行时分别为 `@precinct/pi`（`pi`）、`@precinct/codex`（`codex`）、`@precinct/claude-code`（`claude-code`）和 `@precinct/dsh`（`dsh`）。按 [ADR 0009](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0009-alcove-without-dsh.md)，Alcove 0.1.8 起随安装包预装 dsh、pi、codex 三个插件，可在插件列表里停用或卸载；claude-code 需要另外安装。

## 结构

- **Go 原生边车**：声明 `runtime_provider` 与 `settings_page` 能力，在 `<数据目录>/managed-runtime/{pi,codex}` 下按平台版本锁（`releases.json`）下载并经 SHA-256 校验后原子切换 `current.json`，或校验复用本机已安装的 `pi` / `codex` 可执行文件，就绪后经 `alcove-plugin/1` 注册对应运行时。
- **Node 协议适配层**：由 Alcove 随包的 Node 直接运行，一端讲 Alcove 运行时 JSON-RPC 子集与宿主回连协议 `alcove-bridge/1`，另一端驱动 `pi --mode rpc` 或 `codex app-server --listen stdio://`；状态隔离在 `<数据目录>/runtimes/{pi,codex}`，仅使用 Alcove 系统钥匙串 API Key 凭据，统一接入 `workspace-write + ask` 越界审批、提问表单、`SOUL.md`（`Index` 人格）、个人上下文、`oriel/2` 浏览器工具与 `precinct-cli` 技能；Codex 托管模式使用 Alcove 选择的服务和模型。OpenAI 与自定义 Responses 路由由 Codex CLI 直连。自定义 Chat Completions 路由由 Codex 插件在本机将 Responses 转为 Chat Completions，直接请求所选服务，MCP 采样使用同一路由。其他需要转换的协议仍通过 `@earendil-works/pi-ai` 适配。

## Codex 工作区工具

通过本机协议桥接时，插件逐次合并请求里的 `tools` 和开发者提供的 `additional_tools`，保留自定义工具的命名空间。使用 GPT-6 且 Codex 可执行文件旁缺少 `codex-code-mode-host` 时，插件给本地 CLI 使用 `alcove-bridge-` 前缀的模型别名，让它直接提供终端工具。上游请求和 MCP 采样仍使用 Alcove 中选定的模型。原生模式和直连 Responses 的路径保持不变。

## dsh 运行时

在个人工作区的 dsh 设置页可选择下载锁定版本，或填写本机 dsh 命令路径。本机命令须满足 `>=0.2.1-rc.5 <0.2.2`，包括 `0.2.1-rc.5` 和 `0.2.1`。首次离线使用需要预先安装兼容的本机命令。托管下载的归档发布在本仓库的 `dsh-v*` Release（当前 [`dsh-v0.2.1-rc.5`](https://github.com/yiyiSmallti/precinct-runtimes/releases/tag/dsh-v0.2.1-rc.5)，含 darwin-arm64、darwin-amd64、windows-amd64），`releases.json` 以 `tree: true` 和相对 `entry` 锁定各平台归档的 SHA-256。

dsh 沿用 `<数据目录>/dsh` 中的会话和 profile。启动时将插件自带的 bridge 及工作区启用的兼容 Cordis bundle 复制进 profile，保留旧会话和已有的 node_modules。插件使用 Alcove 随附的 Node，无需安装 pnpm。首版仅支持自包含 bundle；dsh 不支持组织工作区及通过 `ALCOVE_MCP_CONFIG` 提供的插件 MCP。

## 工作区插件 MCP

Alcove 为托管运行时设置 `ALCOVE_MCP_CONFIG`，指向仅当前用户可读的 JSON 文件。顶层 `mcpServers` 按服务器键列出插件的 `command`、`args`、`cwd` 和 `env`。适配器启动时读取一次并清除该环境变量。插件进程以配置指定的工作目录启动，过滤继承环境中的 `*_API_KEY` 和 `ALCOVE_CUSTOM_*`，再应用配置中的 `env`，包括 Alcove 下发的插件宿主连接参数。

| 运行时 | MCP sampling | `ALCOVE_READ_ONLY=1` |
| --- | --- | --- |
| Pi、Codex 托管模式 | 支持 `sampling/createMessage`，使用正在调用插件工具的会话的模型和路由 | 只暴露声明 `annotations.readOnlyHint: true` 的插件工具 |
| Claude Code 托管模式 | 使用 Claude Code 原生 stdio MCP 客户端，当前无 sampling 支持 | 省略全部 Alcove 插件 MCP 服务器，保留内置 `alcove` 审批服务器 |

Pi 会在下一轮更新模型可用的插件工具。Codex 0.173 只在 `thread/start` 接收新增工具定义，因此新增工具从下一个新会话起可用。服务器移除工具后，现有会话会从下一轮起拒绝相应调用，直到新会话启动前模型仍可能看到旧定义。

### 子代理与插件工具

Charter 协议要求子代理不拿插件工具，但 Codex 和 Claude Code 的原生子代理继承主会话的工具，没有按工具或按服务器过滤的设置。为此关掉子代理（连带 Claude 的技能和斜杠命令）代价太大，所以两者都保留子代理：

- 托管 Codex：子代理 thread 看得到插件工具，但没有绑定 Alcove 会话的 thread 发来的插件调用一律回失败，插件工具实际只在主会话里能用。
- 托管 Claude Code：子代理可以调插件工具；Claude 不实现 sampling，所以不存在 sampling 归属问题。
- Pi 不加载第三方扩展，也不向子进程保留插件 IPC 连接变量。

本机模式（如 `claude-code-native`）沿用用户自己的配置，不加载 Alcove 插件 MCP。

## 构建

```sh
./build.sh dist
```

各插件的构建产物位于 `dist/precinct-<插件名>-<version>.tgz`。

许可：MIT。

## MCP 端到端验证

```sh
TMPDIR=/private/tmp node e2e/mcp.test.mjs
TMPDIR=/private/tmp node e2e/claude-code.test.mjs
TMPDIR=/private/tmp node e2e/codex-handover.test.mjs
MCP_TEST_CODEX="$(command -v codex)" node --test e2e/codex-chat.test.mjs
```

`mcp.test.mjs` 使用 PATH 中的真实 Pi/Codex、本地假模型 HTTP 服务和无依赖 Node stdio MCP fixture；可用 `MCP_TEST_PI`、`MCP_TEST_CODEX` 指定二进制。`MCP_TEST_MODULES` 指向含 `@earendil-works/pi-ai` 的 `node_modules`（默认 `/tmp/piai-fixture/node_modules`），用于测试采样和模型协议转换；生产环境由宿主设置 `ALCOVE_RUNTIME_MODULES`。报告写入 `e2e/report/mcp.md`，其中记录复现命令和本次进程/协议证据目录。

Pi/Codex 使用 MCP `2025-06-18`，只读取 tools；名称冲突时使用 `<服务器键>__<原名>`，最多 64 字符，截断后仍冲突时添加数字后缀。服务器初始化或列工具失败会记录并跳过。采样仅允许在工具调用进行中执行，转发文本消息、`systemPrompt` 和 `maxTokens`，忽略 `modelPreferences`，不传工具或开启思考，随会话取消。工具别名保存在运行时状态目录的 `mcp-tool-names.json`，恢复会话时保持名称到服务器的绑定。服务器配置改动在宿主重启运行时后生效。
