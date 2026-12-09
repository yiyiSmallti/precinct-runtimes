# codex-native

node v24.22.1 · darwin/arm64 · 2026-12-09T03:47:28.214Z

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| 受支持版本 0.173.0：登记 codex-native（mode native、readOnly、--native） | PASS |  |
| 受支持版本 0.172.x：登记 codex-native | PASS |  |
| 受支持版本 0.174.0（C4 真实运行验证过）：登记 codex-native | PASS |  |
| 不受支持版本 0.175.0：不登记 codex-native | PASS |  |
| 不受支持版本 0.170.0：不登记 codex-native | PASS |  |
| 默认配置且未安装托管版本：独立登记 codex-native | PASS |  |
| 本机 codex 降级或移除后撤销已登记的 codex-native，恢复后重新登记 | PASS |  |
| PATH 没有 codex：不登记 codex-native（托管仍登记） | PASS |  |
| 本机 app-server 保留两种 API Key，用户主目录无写入 | PASS |  |
| 托管 app-server 只保留选中凭据并使用隔离目录 | PASS |  |
| PATH 上的 npm 垫片 codex.cmd：解析到 cli.js 由 node 探测版本，登记 codex-native | PASS | codex.cmd |
| npm 垫片 codex.cmd：app-server 由 node 启动背后的 cli.js，-c 参数原样传入 | PASS |  |
