# mcp

node v24.22.1 · darwin/arm64

Real pi/codex, local fake model HTTP server, real stdio MCP fixture.
Evidence directory: /var/folders/gn/wvr5dzpd4hs7hl3v5gh9mcj00000gn/T/alcove-mcp-e2e-ahd5Wz
Run: node e2e/mcp.test.mjs

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| pi: lazy startup, configuration snapshot, pagination, naming, isolated env/cwd | PASS |  |
| pi: text blocks and sampling use session model/route without tools or reasoning | PASS |  |
| pi: images reach model and isError remains failure | PASS |  |
| pi: list_changed refreshes catalogue | PASS |  |
| pi: cancellation reaches MCP and aborts sampling HTTP | PASS |  |
| pi: a cancelled call that keeps running cannot sample for the next caller | PASS |  |
| pi: overlapping sessions keep sampling and cancellation isolated | PASS |  |
| pi: a crashed server fails its tool, other servers still run | PASS |  |
| pi: shutdown kills servers and descendants | PASS |  |
| pi: read-only exposes only explicitly readOnlyHint tools | PASS |  |
| pi: resume preserves collision aliases after a server removes a tool | PASS |  |
| pi: sampling preserves custom Responses route and token budget | PASS |  |
| pi: sampling preserves custom Anthropic route and token budget | PASS |  |
| pi: sampling preserves OpenAI endpoint override route and token budget | PASS |  |
| pi: sampling preserves Anthropic endpoint override route and token budget | PASS |  |
| pi: sampling preserves DeepSeek endpoint route and token budget | PASS |  |
| pi: hung initialization is bounded; healthy servers remain usable | PASS |  |
| pi: malformed configuration is logged and session still completes | PASS |  |
| codex: lazy startup, configuration snapshot, pagination, naming, isolated env/cwd | PASS |  |
| codex: text blocks and sampling use session model/route without tools or reasoning | PASS |  |
| codex: images reach model and isError remains failure | PASS |  |
| codex: list_changed refreshes catalogue (new declarations at next session) | PASS |  |
| codex: cancellation reaches MCP and aborts sampling HTTP | PASS |  |
| codex: a cancelled call that keeps running cannot sample for the next caller | PASS |  |
| codex: overlapping sessions keep sampling and cancellation isolated | PASS |  |
| codex: a crashed server fails its tool, other servers still run | PASS |  |
| codex: shutdown kills servers and descendants | PASS |  |
| codex: read-only exposes only explicitly readOnlyHint tools | PASS |  |
| codex: resume preserves collision aliases after a server removes a tool | PASS |  |
| codex: sampling preserves custom Responses route and token budget | PASS |  |
| codex: sampling preserves custom Anthropic route and token budget | PASS |  |
| codex: sampling preserves OpenAI endpoint override route and token budget | PASS |  |
| codex: sampling preserves Anthropic endpoint override route and token budget | PASS |  |
| codex: sampling preserves DeepSeek endpoint route and token budget | PASS |  |
| codex: hung initialization is bounded; healthy servers remain usable | PASS |  |
| codex: malformed configuration is logged and session still completes | PASS |  |
