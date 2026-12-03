# pi

node v24.22.3 · linux/x64 · 2026-12-03T19:36:22.517Z

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| npm 垫片 pi.cmd：解析到 cli.js 由 node 启动，-e/--session 路径原样传入，回合完成 | PASS |  |
| 解析不出脚本的垫片：prompt 报错，适配器继续响应 | PASS | cannot resolve the script behind <tmp>/npm/pi.cmd |
