# codex-handover

node v24.22.1 · darwin/arm64 · 2026-12-09T03:40:41.592Z

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| 接手等 unsubscribe 期间同一会话来的 prompt：等接手完成，在接手的线程上开 turn 并正常结束 | PASS |  |
| 从空闲的会话接走线程时，原会话来的 prompt 等交接完成，另起新线程而不碰被接走的线程 | PASS |  |
| 线程正被别的会话跑着：拒绝接手（-32002），那一轮照常结束 | PASS |  |
| session/resume 与 prompt 同一次写入：prompt 不抢在接手前，接手成功且在接手的线程上开 turn；原会话同批的 prompt 另起新线程 | PASS |  |
| 两次接手同一线程排队、中间会话同批来了 prompt：后一次接手期间它也被挡住，所有 turn 都能结束 | PASS |  |
