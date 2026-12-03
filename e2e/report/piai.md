# piai

node v24.22.1 · darwin/arm64 · 2026-12-03T08:43:54.276Z

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| 密钥文件优先于静态环境变量，gatehouse 头到达 | PASS | Bearer tok-one |
| 令牌在文件里换新后按请求重读 | PASS | Bearer tok-two |
| 文件缺失回落 ALCOVE_CUSTOM_API_KEY | PASS | Bearer tok-fallback |
