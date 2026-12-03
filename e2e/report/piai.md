# piai

node v24.22.3 · linux/x64 · 2026-12-03T18:51:07.911Z

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| 密钥文件优先于静态环境变量，gatehouse 头到达 | PASS |  |
| 令牌在文件里换新后按请求重读 | PASS |  |
| 文件缺失回落 ALCOVE_CUSTOM_API_KEY | PASS |  |
| Claude 转换器：用户消息与工具结果里的图片转成 pi-ai 图片内容送达上游 | FAIL | image VVNFUg== missing upstream: |
