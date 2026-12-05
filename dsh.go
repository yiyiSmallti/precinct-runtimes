package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var dshSkippedBundle = regexp.MustCompile(`(?m)^dsh: skipping profile bundle "([@a-zA-Z0-9./_-]+)":`)

var dshProfileName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`)

// dshCommand also handles npm's Windows command shims and POSIX bin symlinks.
func dshCommand(ctx context.Context, bin, nodeExe string, args ...string) (*exec.Cmd, error) {
	if !filepath.IsAbs(bin) {
		return nil, errors.New("PRECINCT_RUNTIME_BIN must be an absolute path")
	}
	target, err := filepath.EvalSymlinks(bin)
	if err != nil {
		return nil, err
	}
	switch strings.ToLower(filepath.Ext(target)) {
	case ".js", ".mjs", ".cjs":
		if nodeExe == "" {
			nodeExe, err = exec.LookPath("node")
			if err != nil {
				return nil, err
			}
		}
		return exec.CommandContext(ctx, nodeExe, append([]string{target}, args...)...), nil
	default:
		return commandFor(ctx, target, args...)
	}
}

func runDSHAdapter(pkgRoot, nodeExe string) error {
	name := os.Getenv("ALCOVE_PROFILE")
	if name == "node_modules" || !dshProfileName.MatchString(name) || !filepath.IsLocal(name) || strings.HasSuffix(name, ".") {
		return errors.New("invalid ALCOVE_PROFILE")
	}
	data, err := dataDirectory()
	if err != nil {
		return err
	}
	for key, value := range map[string]string{
		"DSH_HOME":                   filepath.Join(data, "dsh"),
		"DSH_TELEMETRY_DISABLED":     "1",
		"NO_UPDATE_NOTIFIER":         "1",
		"npm_config_update_notifier": "false",
	} {
		if err := os.Setenv(key, value); err != nil {
			return err
		}
	}
	bin := os.Getenv("PRECINCT_RUNTIME_BIN")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	probe, err := dshCommand(ctx, bin, nodeExe, "--version")
	if err != nil {
		return err
	}
	out, err := probe.Output()
	if err != nil {
		return fmt.Errorf("dsh --version: %w", err)
	}
	version := strings.TrimSpace(string(out))
	if ok, err := dshVersionSatisfies(version, supportedDSH); err != nil || !ok {
		return fmt.Errorf("unsupported dsh version (requires %s)", supportedDSH)
	}
	dump := func(template bool) error {
		args := []string{"--profile", name}
		if template {
			args = append(args, "--from-default-profile", "sdk")
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		cmd, err := dshCommand(ctx, bin, nodeExe, append(args, "--dump-config")...)
		if err != nil {
			return err
		}
		// Composed config can contain credentials and stdout belongs to JSON-RPC.
		var diagnostics bytes.Buffer
		cmd.Stderr = &diagnostics
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("dsh --dump-config for %s: %w", name, err)
		}
		// dsh exits successfully even when a broken patch was skipped.
		if skipped := dshSkippedBundle.FindSubmatch(diagnostics.Bytes()); skipped != nil {
			return fmt.Errorf("dsh --dump-config skipped bundle %s", skipped[1])
		}
		return nil
	}
	err = withDSHProfile(data, name, true, func(profiles *os.Root) error {
		profile, err := openDirectory(profiles, name, false)
		if errors.Is(err, os.ErrNotExist) {
			if err := dump(true); err != nil {
				return err
			}
			profile, err = openDirectory(profiles, name, false)
		}
		if err != nil {
			return err
		}
		defer profile.Close()
		return syncDSHProfile(profile, pkgRoot, version, filepath.SplitList(os.Getenv("ALCOVE_PLUGIN_PACKAGES")), func() error { return dump(false) })
	})
	if err != nil {
		return err
	}
	cmd, err := dshCommand(context.Background(), bin, nodeExe, "--profile", name)
	if err != nil {
		return err
	}
	return execNode(cmd.Path, cmd.Args[1:])
}

// The persistent lock inode is shared by boot and workspace removal. Closing it
// before exec allows several tasks to use the same synchronized profile.
func withDSHProfile(data, name string, create bool, action func(*os.Root) error) error {
	if create {
		if err := os.MkdirAll(data, 0700); err != nil {
			return err
		}
	}
	root, err := os.OpenRoot(data)
	if err != nil {
		return err
	}
	defer root.Close()
	home, err := openDirectory(root, "dsh", create)
	if err != nil {
		return err
	}
	defer home.Close()
	profiles, err := openDirectory(home, "profiles", create)
	if err != nil {
		return err
	}
	defer profiles.Close()
	lockName := "." + name + ".lock"
	info, err := profiles.Lstat(lockName)
	if err == nil && !info.Mode().IsRegular() {
		return errors.New("invalid dsh profile lock")
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	lock, err := profiles.OpenFile(lockName, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := lockDSHProfile(lock); err != nil {
		return fmt.Errorf("lock dsh profile %s: %w", name, err)
	}
	return action(profiles)
}

func removeDSHWorkspace(dataDir, id string) error {
	if !filepath.IsAbs(dataDir) || !dshProfileName.MatchString(id) || strings.HasSuffix(id, ".") {
		return errors.New("invalid dsh workspace removal")
	}
	name := "ws-" + id
	err := withDSHProfile(dataDir, name, false, func(profiles *os.Root) error {
		info, err := profiles.Lstat(name)
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return errors.New("invalid workspace profile directory")
		}
		return profiles.RemoveAll(name)
	})
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
