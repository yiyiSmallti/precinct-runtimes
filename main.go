package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"

	alcove "github.com/yiyiSmallti/precinct-dovetail/sdk/alcove-plugin-go"
	"github.com/yiyiSmallti/precinct-dovetail/sdk/alcove-plugin-go/jsonrpc"
)

//go:embed providers.json
var providersJSON []byte

var providerID, version string

type provider struct {
	Kind        string `json:"kind"`
	Title       string `json:"title"`
	Command     string `json:"command"`
	Description string `json:"description"`
	// ManagedDownload is false when the runtime cannot be downloaded by
	// Alcove (claude-code: npm-only distribution) — the local command is
	// required and the settings page says so.
	ManagedDownload *bool `json:"managedDownload,omitempty"`
}

func main() {
	if len(os.Args) >= 2 && os.Args[1] == "adapter" {
		if err := runAdapter(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func runAdapter(extraArgs []string) error {
	if providerID == "" {
		return errors.New("providerID not set in binary")
	}
	selfExe, err := os.Executable()
	if err != nil {
		return err
	}
	if realExe, err := filepath.EvalSymlinks(selfExe); err == nil {
		selfExe = realExe
	}
	pkgRoot := filepath.Dir(filepath.Dir(selfExe))
	nodeExe := os.Getenv("ALCOVE_NODE")
	if nodeExe == "" {
		var lookErr error
		nodeExe, lookErr = exec.LookPath("node")
		if lookErr != nil {
			return errors.New("ALCOVE_NODE is unset and node was not found on PATH")
		}
	}
	if providerID == "dsh" {
		return runDSHAdapter(pkgRoot, nodeExe)
	}
	script := filepath.Join(pkgRoot, "adapter", providerID, "bin.js")
	if _, err := os.Stat(script); err != nil {
		return fmt.Errorf("adapter entry script missing at %s: %w", script, err)
	}
	return execNode(nodeExe, append([]string{script}, extraArgs...))
}

func run(ctx context.Context) error {
	providers, err := decodeJSON[map[string]provider](providersJSON)
	if err != nil {
		return err
	}
	releases, err := loadReleases(providers)
	if err != nil {
		return err
	}
	if len(os.Args) == 2 && os.Args[1] == "validate-releases" {
		return nil
	}
	p, ok := providers[providerID]
	if !ok || version == "" {
		return errors.New("build this sidecar with build.sh to set its provider and version")
	}
	dir, err := dataDirectory()
	if err != nil {
		return err
	}
	selfExe, err := os.Executable()
	if err != nil {
		return err
	}
	if realExe, err := filepath.EvalSymlinks(selfExe); err == nil {
		selfExe = realExe
	}
	a := &app{
		name:     "@precinct/" + providerID,
		selfExe:  selfExe,
		provider: p,
		store:    store{dataDir: dir, provider: providerID, command: p.Command},
		pin:      releases[providerID],
		platform: runtime.GOOS + "-" + runtime.GOARCH,
	}
	return serve(ctx, a)
}

func dataDirectory() (string, error) {
	dir := os.Getenv("ALCOVE_DATA_DIR")
	if dir == "" {
		switch runtime.GOOS {
		case "darwin":
			home, err := os.UserHomeDir()
			if err != nil {
				return "", err
			}
			dir = filepath.Join(home, "Library", "Application Support", "Alcove")
		case "windows":
			local := os.Getenv("LOCALAPPDATA")
			if local == "" {
				return "", errors.New("LOCALAPPDATA is required when ALCOVE_DATA_DIR is unset")
			}
			dir = filepath.Join(local, "Alcove")
		default:
			home, err := os.UserHomeDir()
			if err != nil {
				return "", err
			}
			dir = filepath.Join(home, ".local", "share", "alcove")
		}
	}
	if strings.ContainsAny(dir, "\x00\r\n") {
		return "", errors.New("invalid Alcove data directory")
	}
	return filepath.Abs(dir)
}

func serve(ctx context.Context, a *app) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	a.ctx = ctx
	var initialized atomic.Bool
	ready := make(chan struct{})
	a.rpc = jsonrpc.New(os.Stdin, os.Stdout, jsonrpc.HandlerFuncs{
		OnRequest: func(_ context.Context, method string, raw json.RawMessage) (any, error) {
			if method == "hello" {
				var hello alcove.Hello
				if err := json.Unmarshal(raw, &hello); err != nil || hello.Protocol != alcove.Protocol {
					return nil, jsonrpc.Errorf(jsonrpc.CodeInvalidParams, "expected Alcove protocol %d", alcove.Protocol)
				}
				if !initialized.CompareAndSwap(false, true) {
					return nil, errors.New("hello already received")
				}
				response := alcove.Ready{Name: a.name, Version: version, UIContributions: []json.RawMessage{}}
				if hello.Has("settings_page") {
					initial, err := json.Marshal(a.page())
					if err != nil {
						return nil, err
					}
					response.UIContributions = append(response.UIContributions, initial)
				}
				return jsonrpc.Then{Result: response, After: func() {
					a.hello = hello
					close(ready)
					go a.bootstrap()
				}}, nil
			}
			select {
			case <-ready:
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(3 * time.Second):
				return nil, errors.New("Alcove handshake has not completed")
			}
			switch method {
			case "onWorkspaceEvent":
				return struct{}{}, a.onWorkspaceEvent(raw)
			case "onUiAction":
				var action alcove.UIAction
				if err := json.Unmarshal(raw, &action); err != nil {
					return nil, jsonrpc.Errorf(jsonrpc.CodeInvalidParams, "invalid settings action")
				}
				return struct{}{}, a.onUIAction(action)
			case "shutdown":
				a.finishShutdown()
				return jsonrpc.Then{Result: struct{}{}, After: cancel}, nil
			default:
				return nil, jsonrpc.Errorf(jsonrpc.CodeMethodNotFound, "unsupported sidecar method")
			}
		},
		OnNotify: func(method string, raw json.RawMessage) {
			if method != "onWorkspaceEvent" {
				return
			}
			select {
			case <-ready:
				go func() {
					if err := a.onWorkspaceEvent(raw); err != nil {
						a.log("warn", err.Error())
					}
				}()
			default:
			}
		},
	})
	result := make(chan error, 1)
	go func() { result <- a.rpc.Serve(ctx) }()
	select {
	case err := <-result:
		a.finishShutdown()
		return err
	case <-ctx.Done():
		a.finishShutdown()
		return nil
	}
}
