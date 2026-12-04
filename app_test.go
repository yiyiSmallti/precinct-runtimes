package main

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	alcove "github.com/yiyiSmallti/precinct-dovetail/sdk/alcove-plugin-go"
	"github.com/yiyiSmallti/precinct-dovetail/sdk/alcove-plugin-go/jsonrpc"
)

func TestRegistrationWithdrawsUnusableCommands(t *testing.T) {
	s := store{dataDir: t.TempDir(), provider: "pi", command: "pi"}
	root, err := s.open(true)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	const version = "1.0.0"
	executable := version + "/" + s.exeName()
	versionDir := filepath.Join(s.rootPath(), version)
	if err := root.Mkdir(version, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := root.WriteFile(executable, []byte("fixture binary"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePointer(root, pointer{Version: version, Executable: executable}, "test"); err != nil {
		t.Fatal(err)
	}

	// Run both JSON-RPC peers in memory and record the host calls.
	type request struct {
		method string
		params json.RawMessage
	}
	requests := make(chan request, 16)
	pluginPipe, hostPipe := net.Pipe()
	defer pluginPipe.Close()
	defer hostPipe.Close()
	plugin := jsonrpc.New(pluginPipe, pluginPipe, jsonrpc.HandlerFuncs{})
	host := jsonrpc.New(hostPipe, hostPipe, jsonrpc.HandlerFuncs{
		OnRequest: func(_ context.Context, method string, params json.RawMessage) (any, error) {
			requests <- request{method, params}
			return nil, nil
		},
	})
	go plugin.Serve(t.Context())
	go host.Serve(t.Context())
	a := app{
		ctx: t.Context(), rpc: plugin, hello: alcove.Hello{GrantedCaps: []string{"runtime_provider"}},
		selfExe: filepath.Join(s.dataDir, "sidecar"), provider: provider{Kind: "pi", Command: "pi"}, store: s,
	}
	next := func(t *testing.T, want string) json.RawMessage {
		t.Helper()
		select {
		case req := <-requests:
			if req.method != want {
				t.Fatalf("host request = %s, want %s", req.method, want)
			}
			return req.params
		default:
			t.Fatalf("missing host request %s", want)
			return nil
		}
	}
	register := func(t *testing.T) {
		t.Helper()
		if err := a.syncRegistration(); err != nil {
			t.Fatal(err)
		}
		reg, err := decodeJSON[alcove.RuntimeRegistration](next(t, "runtime.register"))
		if err != nil || reg.Kind != "pi" || reg.Command != a.selfExe || len(reg.Args) != 1 || reg.Args[0] != "adapter" || reg.Env["PRECINCT_RUNTIME_BIN"] != filepath.Join(versionDir, s.exeName()) {
			t.Fatalf("registration = %+v, error: %v", reg, err)
		}
	}
	withdraw := func(t *testing.T) {
		t.Helper()
		params, err := decodeJSON[map[string]string](next(t, "runtime.unregister"))
		if err != nil || params["kind"] != "pi" || a.registered != "" {
			t.Fatalf("unregister = %+v, error: %v, registered = %q", params, err, a.registered)
		}
	}

	t.Run("managed version was removed", func(t *testing.T) {
		register(t)
		moved := filepath.Join(s.dataDir, "old-version")
		if err := os.Rename(versionDir, moved); err != nil {
			t.Fatal(err)
		}
		defer func() {
			if err := os.Rename(moved, versionDir); err != nil {
				t.Fatal(err)
			}
		}()
		if err := a.syncRegistration(); err == nil || !strings.Contains(err.Error(), "open installed version") {
			t.Fatalf("registration error = %v", err)
		}
		withdraw(t)
		if got := a.page().Sections[0].Description; !strings.Contains(got, "托管安装状态异常：") || !strings.Contains(got, "open installed version") {
			t.Fatalf("settings status = %q", got)
		}
	})

	nonExecutable := filepath.Join(s.dataDir, "note.txt")
	if err := os.WriteFile(nonExecutable, []byte("ordinary text"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, path, status string }{
		{"missing local command", filepath.Join(s.dataDir, "missing"), "无法访问本机命令："},
		{"local command is a directory", s.dataDir, "指定路径不是可执行文件："},
		{"non-executable local file", nonExecutable, "指定路径不是可执行文件："},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if runtime.GOOS == "windows" && tc.path == nonExecutable {
				t.Skip("Windows does not use POSIX executable mode bits")
			}
			a.prefs = pluginPrefs{Source: "managed"}
			register(t)
			payload, err := json.Marshal(map[string]any{"values": map[string]string{"source": "local", "command_path": tc.path}})
			if err != nil {
				t.Fatal(err)
			}
			if err := a.savePrefs(payload); err != nil {
				t.Fatal(err)
			}
			next(t, "settings.write")
			withdraw(t)
			page, err := decodeJSON[struct {
				ID   string       `json:"id"`
				Data settingsPage `json:"data"`
			}](next(t, "ui.update"))
			if err != nil {
				t.Fatal(err)
			}
			if got := page.Data.Sections[0].Description; !strings.Contains(got, tc.status) || !strings.Contains(got, filepath.Clean(tc.path)) {
				t.Fatalf("settings status = %q, want %q and %q", got, tc.status, filepath.Clean(tc.path))
			}
		})
	}
}
