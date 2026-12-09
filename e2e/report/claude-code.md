# claude-code

node v24.22.1 · darwin/arm64 · 2026-12-09T06:16:38.108Z

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| 允许：桥 allowed-once → MCP 收到 allow，工具结果进事件流 | PASS | {"behavior":"allow","updatedInput":{"command":"echo hello-from-fake"}} |
| 拒绝：桥 rejected → MCP 收到 deny | PASS | {"behavior":"deny","message":"rejected in Alcove"} |
| 桥不可达：MCP 立刻 deny（绝不回落 allow） | PASS | {"behavior":"deny","message":"rejected in Alcove"} |
| 档位：完全放行带 --permission-mode bypassPermissions；确认每一步带 --permission-mode default 并经权限工具问桥 | PASS |  |
| 只读：--disallowedTools 四个全在，权限请求不过桥直接 deny | PASS | {"behavior":"deny","message":"工作区处于只读期间，这项操作被禁用"} |
| 续聊映射：适配器重启后 session/resume 让 claude 带 --resume 原会话 id | PASS |  |
| 托管 vs 本机：SOUL/模型/CLAUDE_CONFIG_DIR 只在托管；mcp-config 都在状态目录；两种都关掉后台任务 | PASS |  |
| 本机模式 + 插件技能（pstack）：包目录 --add-dir 可读、Edit/Write/NotebookEdit 被禁、沙盒 denyWrite 挡住 shell 写入，/poteto-mode 带技能正文和绝对目录进这一轮 | PASS |  |
| 转换器：只绑 loopback，无 bearer/错 bearer 一律拒绝 | PASS |  |
| 并发审批按来源会话绑定；取消仅撤回对应审批 | PASS |  |
| 旧进程迟到的 result 和 close 不结束替换进程的回合 | PASS |  |
| 连续两轮使用当前 assistant 用量，多内容块只记一次 | PASS |  |
| 自定义 Anthropic 请求保留消息与请求头，凭据轮换和回落均在同一进程生效 | PASS |  |
| Windows npm 垫片 claude.cmd：解析到 cli.js 由 node 启动，参数原样传入 | PASS |  |
| 插件 MCP 合并、隔离环境、保留工作目录和参数，重启 Claude 后继续使用已读配置 | FAIL | Expected values to be strictly deep-equal:
+ actual - expected

  {
    hasConfigPath: false,
    kind: 'mcpEnv',
+   teamsDisabled: false,
-   teamsDisabled: true,
    workflowsDisabled: false
  } |
| 只读 Claude 仅使用内置 alcove 服务器，不加载 Alcove 插件 MCP | PASS |  |
| 本机 Claude 仅使用内置 alcove 服务器，不加载 Alcove 插件 MCP | PASS |  |
| 接手：session/resume{agentSessionId} 接上给的 claude 会话并告知；session/release 结束进程，下一轮再 --resume | PASS |  |
| 接手别的会话持有的 claude 会话：原会话忙则拒绝；空闲则先结束其进程、解除映射，再由新会话 --resume，原会话下一轮另起 | PASS |  |
| 连续两次接手同一 claude 会话：后一次等前一次把原进程结束后再判归属，同一时刻只有一个进程 | PASS |  |
| 接手未完成时 session/release：等原持有会话的进程退出后才应答 | PASS |  |
| session/resume 与 prompt 同一次写入：prompt 等接手完成再 --resume，原会话同批的 prompt 另起 | PASS |  |
| 取消排在别的接手后面、被挡住的 prompt（原会话进程仍挂着）：这一轮只结束一次 | PASS |  |
