# codex-native

node v24.22.1 · darwin/arm64 · 2026-12-03T11:23:46.726Z

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| 受支持版本 0.173.0：登记 codex-native（mode native、readOnly、--native） | PASS |  |
| 受支持版本 0.172.x：登记 codex-native | PASS |  |
| 不受支持版本 0.170.0：不登记 codex-native | PASS |  |
| 默认配置且未安装托管版本：独立登记 codex-native | PASS |  |
| PATH 没有 codex：不登记 codex-native（托管仍登记） | PASS |  |
| 本机 app-server 保留两种 API Key，用户主目录无写入 | PASS |  |
| 托管 app-server 只保留选中凭据并使用隔离目录 | PASS |  |
