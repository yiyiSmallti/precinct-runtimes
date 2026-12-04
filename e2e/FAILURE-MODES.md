# Failure Modes — `precinct-runtimes` (`@precinct/pi` & `@precinct/codex`)

Run `go test ./...` for the sidecar regressions linked below. Full host checks need Alcove artifacts and pinned Pi/Codex binaries.

## 1. Sidecar Handshake, Binary Resolution & Registration

1. **Missing or corrupted binary pointer (`current.json`)**. The [registration regression](../app_test.go) moves the active version directory away and checks withdrawal and the settings error. Also check `<数据目录>/managed-runtime/<provider>/current.json` for targets outside the managed folder, symlinks and non-executable files. Each invalid target must prevent registration and produce a clear settings error.
2. **Download tampering or partial archive**. The [installation regression](../install_test.go) checks that a checksum mismatch or incomplete download preserves the active binary and pointer and cleans up staging. Verify the pin in `releases.json` and that the `.stage-<nonce>` directory is held under `os.Root`. Pointer activation must follow file `Sync()` and use an atomic rename.
3. **Switching from managed to an invalid local command**. The [settings regression](../app_test.go) checks withdrawal and a path-specific error for missing paths, directories and files without POSIX executable permission. The old managed binary remains available during the switch to detect fallback.
4. **Sidecar crash or plugin uninstall while tasks exist**: Stopping or uninstalling `@precinct/pi` or `@precinct/codex` unregisters the runtime in Alcove and terminates active adapter processes; subsequent prompts on tasks bound to that runtime must fail explicitly in Chinese without silently downgrading to `dsh`.
5. **Cross-platform adapter launch without system `node` on `PATH`**: Registering the sidecar binary itself (`<sidecar> adapter`) lets Alcove's `Launch` inject `ALCOVE_NODE` and `ALCOVE_RUNTIME_MODULES` before invoking the Node adapter, avoiding reliance on a globally installed Node runtime.

## 2. State, Credential & Extension Isolation

6. **Touching `~/.pi` or `~/.codex` or using subscription OAuth**: Both adapters must redirect all agent state (`PI_CODING_AGENT_DIR=<数据目录>/runtimes/pi/agent`, `PI_CODING_AGENT_SESSION_DIR=<数据目录>/runtimes/pi/sessions`, `CODEX_HOME=<数据目录>/runtimes/codex`), disable telemetry/version checks (`PI_OFFLINE=1`, `PI_TELEMETRY=0`, `PI_SKIP_VERSION_CHECK=1`, `analytics.enabled = false`), and authenticate exclusively with Alcove's injected API-key environment variables (never writing API keys into `auth.json`, `models.json`, or `config.toml` on disk).
7. **Untrusted project-local `.pi/extensions`**: `@precinct/pi` must pass `--no-approve --no-extensions -e <bundled-extension.mjs>` so executable code inside a workspace's `.pi/` folder never auto-runs with user privileges.
8. **Single-use `ALCOVE_BRIDGE_HOST_TOKEN` consumption**: `ALCOVE_BRIDGE_HOST_TOKEN` can only complete `host.hello` once per Alcove runtime launch, and must be stripped from child tool environments so shell commands cannot hijack the host callback socket.

## 3. Protocol Translation, Permissions & Shared Context

9. **Codex `wire_api = "responses"` against non-Responses Alcove credentials**: Codex `0.172.0` rejects `wire_api = "chat"` and speaks `/v1/responses` only. When the active credential is not `openai` or `custom` (`openai-responses`), `@precinct/codex` must run an authenticated `127.0.0.1:0` loopback `/v1/responses` server backed by `@earendil-works/pi-ai` (`streamSimple`), translating `instructions`, `input` messages, `function_call`, `function_call_output`, reasoning deltas, text deltas, tool calls, and DSML repairs without dropping multi-step tool call correlation (`call_id`).
10. **Out-of-workspace writes and escalated commands (`workspace-write + ask`)**: Writes or edits outside `cwd` (including symlinks pointing outside `cwd`) and risky/escalated shell commands must block on `alcove-bridge/1` `approval.ask` (recording to `decisions.jsonl`) and abort/reject cleanly when denied or cancelled.
11. **`ask_user_question` and `oriel/2` browser tools**: Both runtimes must expose `ask_user_question` (bridged to `questions.ask`) and, when `ORIEL_HOST` + `ORIEL_HOST_TOKEN` are present, workspace browser tools bridged to `oriel/2`.
12. **Persona (`SOUL.md`), `personal/AGENTS.md`, skills & session resume**: `ALCOVE_SOUL_FILE` must be read once at startup and injected alongside `alcove:baseline`, `personal/AGENTS.md`, `personal/skills`, and `PRECINCT_*_CLI` skills without overwriting Codex's native `base_instructions` (`apply_patch` / shell guidance), and sessions must resume cleanly across process restarts.
