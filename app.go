package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	alcove "github.com/yiyiSmallti/precinct-dovetail/sdk/alcove-plugin-go"
	"github.com/yiyiSmallti/precinct-dovetail/sdk/alcove-plugin-go/jsonrpc"
)

const settingsID = "runtime"

type pluginPrefs struct {
	Source      string `json:"source,omitempty"`      // "managed" | "local"; unset: see app.effectiveSource
	CommandPath string `json:"commandPath,omitempty"` // explicit local path or "" to auto-locate
}

// effectiveSource is where the binary comes from. Unset, a managed copy
// already installed (or its broken state) stays in use; otherwise a command the user already has
// (installed from 设置 › Agent, say) is reused rather than downloading a
// second copy of the same agent.
func (a *app) effectiveSource(p pluginPrefs) string {
	switch p.Source {
	case "local", "managed":
		return p.Source
	}
	if a.provider.Kind == "dsh" || (a.provider.ManagedDownload != nil && !*a.provider.ManagedDownload) {
		return "managed"
	}
	if cur, err := a.store.current(); err != nil || cur.absolute != "" {
		return "managed" // a managed copy, even a broken one, says so itself
	}
	if _, err := locateLocalCommand(a.provider.Command); err == nil {
		return "local"
	}
	return "managed"
}

type app struct {
	ctx      context.Context
	rpc      *jsonrpc.Conn
	hello    alcove.Hello
	name     string
	selfExe  string
	provider provider
	store    store
	pin      release
	platform string

	mu         sync.Mutex
	publish    sync.Mutex
	prefs      pluginPrefs
	registered string
	native     bool
	job        *operation
	stopping   bool
	feedback   string
}

type operation struct {
	action string
	cancel context.CancelFunc
	done   chan struct{}
}

func (a *app) bootstrap() {
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
	defer cancel()
	var out struct {
		Value json.RawMessage `json:"value"`
	}
	if err := a.rpc.Call(ctx, "settings.read", map[string]any{"ns": a.name}, &out); err == nil && len(out.Value) > 0 && string(out.Value) != "null" {
		var p pluginPrefs
		if json.Unmarshal(out.Value, &p) == nil {
			a.mu.Lock()
			a.prefs = p
			a.mu.Unlock()
		}
	}
	a.syncRegistration()
	if a.hello.Has("settings_page") {
		a.updatePage()
	}
}

func (a *app) onWorkspaceEvent(raw json.RawMessage) error {
	if a.provider.Kind != "dsh" || !a.hello.Has("workspace_hook") {
		return nil
	}
	var event alcove.WorkspaceEvent
	if err := json.Unmarshal(raw, &event); err != nil {
		return err
	}
	if event.Kind != "removed" {
		return nil
	}
	return removeDSHWorkspace(a.store.dataDir, event.Workspace.ID)
}

func (a *app) resolveBinary(prefs pluginPrefs) (exePath, summary string, err error) {
	if a.provider.ManagedDownload != nil && !*a.provider.ManagedDownload {
		// No managed download for this runtime: the local command is the
		// only source, and its version must be supported.
		return a.resolveLocalChecked(prefs)
	}
	if a.effectiveSource(prefs) == "local" {
		if a.provider.Kind == "dsh" {
			return a.resolveLocalChecked(prefs)
		}
		target := strings.TrimSpace(prefs.CommandPath)
		if target == "" {
			found, findErr := locateLocalCommand(a.provider.Command)
			if findErr != nil {
				return "", "未在本机找到 " + a.provider.Command, findErr
			}
			target = found
		}
		abs, absErr := filepath.Abs(target)
		if absErr != nil {
			return "", "无效路径：" + absErr.Error(), absErr
		}
		fi, statErr := os.Stat(abs)
		if statErr != nil {
			return "", "无法访问本机命令：" + statErr.Error(), statErr
		}
		if fi.IsDir() || (runtime.GOOS != "windows" && fi.Mode().Perm()&0o111 == 0) {
			return "", "指定路径不是可执行文件：" + abs, errors.New("command path is not an executable file")
		}
		return abs, "复用本机命令：" + abs, nil
	}
	cur, curErr := a.store.current()
	if curErr != nil {
		return "", "托管安装状态异常：" + curErr.Error(), curErr
	}
	if cur.absolute == "" {
		return "", "尚未安装托管二进制（点击下方「安装运行时」下载，或切换为复用本机已安装命令）", nil
	}
	return cur.absolute, fmt.Sprintf("已安装托管版本 %s（%s）", cur.Version, cur.absolute), nil
}

// resolveLocalChecked resolves the local command and checks its version
// against the supported upstream versions.
func (a *app) resolveLocalChecked(prefs pluginPrefs) (exePath, summary string, err error) {
	target := strings.TrimSpace(prefs.CommandPath)
	if target == "" {
		found, findErr := locateLocalCommand(a.provider.Command)
		if findErr != nil {
			return "", "未在本机找到 " + a.provider.Command, findErr
		}
		target = found
	}
	abs, absErr := filepath.Abs(target)
	if absErr != nil {
		return "", "无效路径：" + absErr.Error(), absErr
	}
	if fi, statErr := os.Stat(abs); statErr != nil || fi.IsDir() {
		return "", "无法访问本机命令：" + abs, errors.New("command path is not usable")
	}
	if a.provider.Kind == "dsh" {
		if err := checkDSHVersion(abs); err != nil {
			return "", err.Error(), err
		}
	}
	if providerID == "claude-code" {
		if verr := checkClaudeVersion(abs); verr != nil {
			return "", verr.Error(), verr
		}
	}
	return abs, "本机命令：" + abs, nil
}

func checkDSHVersion(exe string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd, err := dshCommand(ctx, exe, os.Getenv("ALCOVE_NODE"), "--version")
	if err != nil {
		return err
	}
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("dsh --version 运行失败：%w", err)
	}
	version := strings.TrimSpace(string(out))
	ok, err := dshVersionSatisfies(version, supportedDSH)
	if err != nil {
		return fmt.Errorf("无法识别本机 dsh 版本，需要 %s", supportedDSH)
	}
	if !ok {
		return fmt.Errorf("本机 dsh 版本 %q 不在受支持的 %s 范围内", version, supportedDSH)
	}
	return nil
}

// checkClaudeVersion gates claude on 2.1.x (ADR 0008 block 4: only that
// line's stream-json and permission-prompt-tool contract is verified).
func checkClaudeVersion(exe string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd, err := commandFor(ctx, exe, "--version")
	if err != nil {
		return fmt.Errorf("无法启动本机 claude：%v", err)
	}
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("claude --version 运行失败：%v", err)
	}
	v := strings.TrimSpace(string(out))
	fields := strings.Fields(v)
	if len(fields) > 0 {
		v = fields[0]
	}
	if !strings.HasPrefix(v, "2.1.") {
		return fmt.Errorf("本机 claude 版本 %s 不在受支持的 2.1.x", v)
	}
	return nil
}

func locateLocalCommand(cmd string) (string, error) {
	if p, err := exec.LookPath(cmd); err == nil {
		return p, nil
	}
	if runtime.GOOS == "windows" {
		return "", fmt.Errorf("%s not found on PATH", cmd)
	}
	home, _ := os.UserHomeDir()
	var candidates []string
	if home != "" {
		matches, _ := filepath.Glob(filepath.Join(home, "node-v*", "bin", cmd))
		candidates = append(candidates, matches...)
		candidates = append(candidates,
			filepath.Join(home, ".local", "bin", cmd),
			filepath.Join(home, ".npm-global", "bin", cmd),
			filepath.Join(home, ".cargo", "bin", cmd),
		)
	}
	candidates = append(candidates,
		filepath.Join("/opt/homebrew/bin", cmd),
		filepath.Join("/usr/local/bin", cmd),
	)
	for _, c := range candidates {
		if fi, err := os.Stat(c); err == nil && !fi.IsDir() && fi.Mode().Perm()&0o111 != 0 {
			return c, nil
		}
	}
	return "", fmt.Errorf("未在 PATH 或常用目录中找到 %s", cmd)
}

func (a *app) syncRegistration() error {
	if !a.hello.Has("runtime_provider") {
		return nil
	}
	if providerID == "codex" {
		defer a.syncNativeRegistration()
	}
	a.mu.Lock()
	prefs := a.prefs
	a.mu.Unlock()

	exePath, _, resolveErr := a.resolveBinary(prefs)
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
	defer cancel()

	if resolveErr != nil || exePath == "" {
		a.mu.Lock()
		wasReg := a.registered != ""
		a.registered = ""
		a.mu.Unlock()
		if wasReg {
			_ = a.rpc.Call(ctx, "runtime.unregister", map[string]string{"kind": a.provider.Kind}, nil)
		}
		return resolveErr
	}

	if err := os.MkdirAll(a.store.statePath(), 0o700); err != nil {
		return err
	}
	reg := alcove.RuntimeRegistration{
		Kind:     a.provider.Kind,
		Title:    a.provider.Title,
		Command:  a.selfExe,
		Args:     []string{"adapter"},
		ReadOnly: a.provider.Kind != "dsh",
		// The tiers the adapter keeps to under ALCOVE_PERMISSION (ADR 0018);
		// dsh's sandbox modes are not mapped yet.
		Permissions: providerPermissions(a.provider.Kind),
		Env: map[string]string{
			"PRECINCT_RUNTIME_BIN":      exePath,
			"PRECINCT_RUNTIME_DATA_DIR": a.store.dataDir,
			"PRECINCT_RUNTIME_STATE":    a.store.statePath(),
		},
	}
	if err := a.rpc.Call(ctx, "runtime.register", reg, nil); err != nil {
		a.log("warn", "runtime.register failed: "+err.Error())
		return err
	}
	a.mu.Lock()
	a.registered = exePath
	a.mu.Unlock()
	if providerID == "claude-code" {
		ctx2, cancel2 := context.WithTimeout(a.ctx, 5*time.Second)
		defer cancel2()
		if err := a.rpc.Call(ctx2, "runtime.register", claudeNativeRegistration(a.selfExe, exePath), nil); err != nil {
			a.log("warn", "runtime.register claude-code-native failed: "+err.Error())
		}
	}
	return nil
}

// claudeNativeEnv marks the native registration of claude-code.
func claudeNativeRegistration(selfExe, exePath string) alcove.RuntimeRegistration {
	return alcove.RuntimeRegistration{
		Kind:     "claude-code-native",
		Title:    "Claude Code（本机）",
		Command:  selfExe,
		Args:     []string{"adapter", "--native"},
		Mode:        "native",
		ReadOnly:    true,
		Permissions: providerPermissions("claude-code"),
		Env: map[string]string{
			"PRECINCT_RUNTIME_BIN": exePath,
		},
	}
}

// providerPermissions are the tiers besides workspace and read-only an
// adapter keeps to (ADR 0018 决定 2).
func providerPermissions(kind string) []string {
	switch kind {
	case "codex", "claude-code", "pi":
		return []string{"ask", "full"}
	}
	return nil
}

// nativeStatus is why codex-native is or is not registered, for the
// settings page.
var nativeStatus atomic.Value // string

// syncNativeRegistration registers codex-native (mode native) when the
// machine's own codex is usable: resolves to an absolute path and reports
// a supported version (0.172.x–0.174.x).
func (a *app) syncNativeRegistration() {
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
	defer cancel()
	exe, err := exec.LookPath("codex")
	if err != nil {
		a.dropNative(ctx, "本机没有找到 codex，未登记 Codex（本机）")
		return
	}
	if real, rerr := filepath.EvalSymlinks(exe); rerr == nil {
		exe = real
	}
	if !filepath.IsAbs(exe) {
		a.dropNative(ctx, "codex 没有解析成绝对路径，未登记 Codex（本机）")
		return
	}
	cmd, err := commandFor(ctx, exe, "--version")
	if err != nil {
		a.dropNative(ctx, "无法解析 codex 垫片背后的脚本，未登记 Codex（本机）")
		return
	}
	out, err := cmd.Output()
	if err != nil {
		a.dropNative(ctx, "codex --version 运行失败，未登记 Codex（本机）")
		return
	}
	v := strings.TrimSpace(strings.TrimPrefix(string(out), "codex-cli"))
	fields := strings.Fields(v)
	if len(fields) > 0 {
		v = fields[len(fields)-1]
	}
	if !strings.HasPrefix(v, "0.172.") && !strings.HasPrefix(v, "0.173.") && !strings.HasPrefix(v, "0.174.") {
		a.dropNative(ctx, "本机 codex 版本 "+v+" 不在受支持的 0.172.x–0.174.x，未登记 Codex（本机）")
		return
	}
	reg := alcove.RuntimeRegistration{
		Kind:     "codex-native",
		Title:    "Codex（本机）",
		Command:  a.selfExe,
		Args:     []string{"adapter", "--native"},
		Mode:        "native",
		ReadOnly:    true,
		Permissions: providerPermissions("codex"),
		Env: map[string]string{
			"PRECINCT_RUNTIME_BIN": exe,
		},
	}
	if err := a.rpc.Call(ctx, "runtime.register", reg, nil); err != nil {
		a.log("warn", "runtime.register codex-native failed: "+err.Error())
		return
	}
	a.mu.Lock()
	a.native = true
	a.mu.Unlock()
	nativeStatus.Store("")
}

// dropNative records why codex-native is unavailable and withdraws a
// registration left over from an earlier successful discovery.
func (a *app) dropNative(ctx context.Context, status string) {
	nativeStatus.Store(status)
	a.mu.Lock()
	was := a.native
	a.native = false
	a.mu.Unlock()
	if was {
		_ = a.rpc.Call(ctx, "runtime.unregister", map[string]string{"kind": "codex-native"}, nil)
	}
}

func (a *app) onUIAction(action alcove.UIAction) error {
	if !a.hello.Has("settings_page") || action.ContributionID != settingsID {
		return errors.New("runtime settings page unavailable")
	}
	if action.Action == "submit" {
		return a.savePrefs(action.Payload)
	}
	switch action.Action {
	case "install", "update", "remove":
	default:
		return jsonrpc.Errorf(jsonrpc.CodeInvalidParams, "unknown runtime action %q", action.Action)
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	if a.stopping {
		return errors.New("runtime sidecar is shutting down")
	}
	if a.job != nil {
		return errors.New("runtime operation already in progress")
	}
	ctx, cancel := context.WithCancel(a.ctx)
	job := &operation{action: action.Action, cancel: cancel, done: make(chan struct{})}
	a.job = job
	a.feedback = ""
	go a.perform(ctx, job)
	return nil
}

func (a *app) savePrefs(raw json.RawMessage) error {
	var body struct {
		Values map[string]json.RawMessage `json:"values"`
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &body)
	}
	a.mu.Lock()
	next := a.prefs
	a.mu.Unlock()
	if v, ok := body.Values["source"]; ok {
		var s string
		if json.Unmarshal(v, &s) == nil && (s == "managed" || s == "local") {
			next.Source = s
		}
	}
	if v, ok := body.Values["command_path"]; ok {
		var s string
		if json.Unmarshal(v, &s) == nil {
			next.CommandPath = strings.TrimSpace(s)
		}
	}
	ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
	defer cancel()
	if err := a.rpc.Call(ctx, "settings.write", map[string]any{"ns": a.name, "value": next}, nil); err != nil {
		return err
	}
	a.mu.Lock()
	a.prefs = next
	a.mu.Unlock()
	regErr := a.syncRegistration()
	a.mu.Lock()
	if regErr != nil {
		a.feedback = "设置已保存，但运行时未就绪：" + regErr.Error()
	} else {
		exe, _, _ := a.resolveBinary(next)
		if exe != "" {
			a.feedback = "设置已保存，运行时已注册就绪。"
		} else {
			a.feedback = "设置已保存（请安装托管二进制后再启动任务）。"
		}
	}
	a.mu.Unlock()
	a.updatePage()
	return nil
}

// Re-read the pins for an update so a changed or invalid override cannot
// silently install the release that was selected at sidecar startup.
func (a *app) installPin() (release, error) {
	providers, err := decodeJSON[map[string]provider](providersJSON)
	if err != nil {
		return release{}, err
	}
	releases, err := loadReleases(providers)
	if err != nil {
		return release{}, err
	}
	pin, ok := releases[a.provider.Kind]
	a.mu.Lock()
	a.pin = pin
	a.mu.Unlock()
	if !ok {
		return release{}, fmt.Errorf("%s 尚无可下载的托管归档", a.provider.Title)
	}
	return pin, nil
}

func (a *app) perform(ctx context.Context, job *operation) {
	defer close(job.done)
	defer job.cancel()
	a.updatePage()

	var result string
	var err error
	switch job.action {
	case "install", "update":
		var pin release
		pin, err = a.installPin()
		if err == nil {
			err = a.store.install(ctx, pin, a.platform)
		}
		if err == nil {
			if err = a.syncRegistration(); err == nil {
				result = "安装完成，运行时已注册到个人工作区。"
			} else {
				err = fmt.Errorf("安装完成，注册运行时失败：%w", err)
			}
		}
	case "remove":
		err = a.store.remove()
		if err == nil {
			_ = a.syncRegistration()
			result = "已移除托管二进制文件。"
		}
	}
	if err != nil {
		result = "操作失败：" + err.Error()
	}

	a.publish.Lock()
	defer a.publish.Unlock()
	a.mu.Lock()
	a.feedback = result
	a.job = nil
	a.mu.Unlock()
	if ctx.Err() == nil {
		a.sendPage()
	}
}

func (a *app) finishShutdown() {
	a.mu.Lock()
	a.stopping = true
	job := a.job
	a.mu.Unlock()
	if job != nil {
		job.cancel()
		select {
		case <-job.done:
		case <-time.After(2 * time.Second):
		}
	}
}

func (a *app) updatePage() {
	a.publish.Lock()
	defer a.publish.Unlock()
	a.sendPage()
}

func (a *app) sendPage() {
	ctx, cancel := context.WithTimeout(a.ctx, time.Second)
	defer cancel()
	params := map[string]any{"id": settingsID, "data": a.page()}
	if err := a.rpc.Call(ctx, "ui.update", params, nil); err != nil && a.ctx.Err() == nil {
		a.log("warn", "could not update runtime settings page")
	}
}

func (a *app) log(level, message string) {
	_ = a.rpc.Notify("log", map[string]string{"level": level, "msg": message})
}

type settingsPage struct {
	ID       string    `json:"id"`
	Type     string    `json:"type"`
	Title    string    `json:"title"`
	Submit   bool      `json:"submit"`
	Sections []section `json:"sections"`
}

type section struct {
	Title       string  `json:"title"`
	Description string  `json:"description,omitempty"`
	Fields      []field `json:"fields,omitempty"`
}

type fieldOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

type field struct {
	ID          string        `json:"id"`
	Type        string        `json:"type"`
	Label       string        `json:"label"`
	Help        string        `json:"help,omitempty"`
	Placeholder string        `json:"placeholder,omitempty"`
	Style       string        `json:"style,omitempty"`
	Value       any           `json:"value,omitempty"`
	Options     []fieldOption `json:"options,omitempty"`
}

func (a *app) page() settingsPage {
	a.mu.Lock()
	prefs, job, feedback, pin := a.prefs, a.job, a.feedback, a.pin
	a.mu.Unlock()

	exe, summary, resolveErr := a.resolveBinary(prefs)
	srcSection := section{
		Title:       "运行来源与隔离状态",
		Description: summary + "\n隔离目录：" + a.store.statePath() + "\n凭据策略：仅使用 Alcove 系统凭据库中的 API Key，不使用订阅登录或外部 ~/.pi、~/.codex 配置。",
		Fields: []field{
			{
				ID:    "source",
				Type:  "select",
				Label: "二进制来源",
				Help:  "本机已装 " + a.provider.Command + " 时默认直接复用；没装时在 Alcove 数据目录内下载经 SHA-256 校验的独立版本。",
				Value: a.effectiveSource(prefs),
				Options: []fieldOption{
					{Value: "managed", Label: "托管安装（SHA-256 校验）"},
					{Value: "local", Label: "复用本机已安装的 " + a.provider.Command},
				},
			},
			{
				ID:          "command_path",
				Type:        "text",
				Label:       "本机命令路径（可选）",
				Help:        "选择「复用本机已安装命令」时生效；留空则自动从 PATH 与常用安装位置查找。",
				Placeholder: "/opt/homebrew/bin/" + a.provider.Command,
				Value:       prefs.CommandPath,
			},
		},
	}

	if a.provider.Kind == "dsh" {
		if pin.Version == "" && a.effectiveSource(prefs) == "managed" && exe == "" && resolveErr == nil {
			summary = "dsh 托管归档尚未发布。"
		}
		srcSection.Description = summary + "\ndsh 数据目录：" + filepath.Join(a.store.dataDir, "dsh")
		srcSection.Fields[1].Help += " 支持版本 " + supportedDSH + "。"
	}
	sections := []section{srcSection}

	cur, curErr := a.store.current()
	managedDesc := "未安装托管版本（目标锁定版本：" + pin.Version + "）"
	if curErr != nil {
		managedDesc = "托管目录状态异常：" + curErr.Error()
	} else if cur.absolute != "" {
		managedDesc = fmt.Sprintf("已安装托管版本 %s（可升级/锁定版本 %s）", cur.Version, pin.Version)
	}
	managedSec := section{Title: "托管二进制管理", Description: managedDesc}
	if job == nil {
		switch {
		case curErr != nil:
			managedSec.Fields = []field{{ID: "remove", Type: "button", Label: "清理异常文件", Style: "danger"}}
		case a.provider.Kind == "dsh" && pin.Version == "":
			managedSec.Description = "此版本尚未发布 dsh 托管归档，可选择本机命令。"
			if cur.absolute != "" {
				managedSec.Description += " 当前已安装 " + cur.Version + "。"
				managedSec.Fields = []field{{ID: "remove", Type: "button", Label: "移除托管文件", Style: "danger"}}
			}
		case cur.absolute == "":
			managedSec.Fields = []field{{ID: "install", Type: "button", Label: "安装运行时", Style: "primary"}}
		default:
			managedSec.Fields = []field{
				{ID: "update", Type: "button", Label: "更新/重装运行时", Style: "primary"},
				{ID: "remove", Type: "button", Label: "移除托管文件", Style: "danger"},
			}
		}
	}
	if providerID == "claude-code" {
		sections = append(sections, section{
			Title:       "本机 claude 命令",
			Description: "这一块不提供托管下载：claude 只经 npm 分发。请在 PATH 安装 2.1.x 的 claude（受支持的版本线），或用下面的本机命令路径指定。Claude Code（托管）以隔离的 CLAUDE_CONFIG_DIR 与 Alcove 凭据运行；Claude Code（本机）以你自己的登录运行。",
		})
	} else {
		sections = append(sections, managedSec)
	}

	if providerID == "codex" {
		note, _ := nativeStatus.Load().(string)
		desc := "本机 codex 可用且版本受支持（0.172.x–0.174.x）：已登记 Codex（本机），它以你自己的登录与配置运行，Alcove 不注入凭据、SOUL 或个人上下文。"
		if note != "" {
			desc = note
		}
		sections = append(sections, section{Title: "本机模式（codex-native）", Description: desc})
	}

	if job != nil {
		feedback = map[string]string{
			"install": "正在下载并校验运行时…",
			"update":  "正在更新并校验运行时…",
			"remove":  "正在移除托管文件…",
		}[job.action]
	}
	if feedback != "" {
		sections = append(sections, section{Title: "操作状态", Description: feedback})
	}
	return settingsPage{
		ID:       settingsID,
		Type:     "settings_page",
		Title:    a.provider.Title + " 运行时",
		Submit:   true,
		Sections: sections,
	}
}
