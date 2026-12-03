# claude-code

node v24.22.1 · darwin/arm64 · 2026-12-03T08:47:43.709Z

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| 允许：桥 allowed-once → MCP 收到 allow，工具结果进事件流 | PASS | {"behavior":"allow","updatedInput":{"command":"echo hello-from-fake"}} |
| 拒绝：桥 rejected → MCP 收到 deny | PASS | {"behavior":"deny","message":"rejected in Alcove"} |
| 桥不可达：MCP 立刻 deny（绝不回落 allow） | PASS | {"behavior":"deny","message":"rejected in Alcove"} |
| 只读：--disallowedTools 四个全在，权限请求不过桥直接 deny | PASS | {"behavior":"deny","message":"工作区处于只读期间，这项操作被禁用"} |
| 续聊映射：适配器重启后 session/resume 让 claude 带 --resume 原会话 id | PASS |  |
| 托管 vs 本机：SOUL/模型/CLAUDE_CONFIG_DIR 只在托管；mcp-config 都在状态目录 | PASS |  |
| 转换器：只绑 loopback，无 bearer/错 bearer 一律拒绝 | PASS |  |
