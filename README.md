# 运行时插件 · Pi 与 Codex

Precinct 系列组件之一，总览与跨项目协议见 [precinct-charter](https://github.com/yiyiSmallti/precinct-charter)（[ADR 0007](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0007-plugin-runtimes-pi-and-codex.md)）。

本仓库构建两个独立的 Alcove 个人工作区可选运行时插件：`@precinct/pi`（`Kind = "pi"`）与 `@precinct/codex`（`Kind = "codex"`），适用于 macOS arm64/Intel 与 Windows x64。

## 结构

- **Go 原生边车**：声明 `runtime_provider` 与 `settings_page` 能力，在 `<数据目录>/managed-runtime/{pi,codex}` 下按平台版本锁（`releases.json`）下载并经 SHA-256 校验后原子切换 `current.json`，或校验复用本机已安装的 `pi` / `codex` 可执行文件，就绪后经 `alcove-plugin/1` 注册对应运行时。
- **Node 协议适配层**：由 Alcove 随包的 Node 直接运行，一端讲 Alcove 运行时 JSON-RPC 子集与宿主回连协议 `alcove-bridge/1`，另一端驱动 `pi --mode rpc` 或 `codex app-server --listen stdio://`；状态隔离在 `<数据目录>/runtimes/{pi,codex}`，仅使用 Alcove 系统钥匙串 API Key 凭据，统一接入 `workspace-write + ask` 越界审批、提问表单、`SOUL.md`（`Index` 人格）、个人上下文、`oriel/2` 浏览器工具与 `precinct-cli` 技能；当 `Codex` 搭配非 Responses 凭据路由时自动启用进程内随机端口 Bearer 鉴权 `/v1/responses` → `@earendil-works/pi-ai` 转换服务。

## 构建

```sh
./build.sh dist
```

构建产物位于 `dist/precinct-pi-<version>.tgz` 与 `dist/precinct-codex-<version>.tgz`。

许可：MIT。
