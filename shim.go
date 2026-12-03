package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	shimScriptRe = regexp.MustCompile(`(?i)"([^"]+\.[cm]?js)"\s+%\*`)
	shimDirRe    = regexp.MustCompile(`(?i)%~?dp0%?\\?`)
)

// commandFor runs exe directly, or for an npm .cmd/.bat shim its target
// script with node, the same resolution as adapter/common/shim.js.
func commandFor(ctx context.Context, exe string, args ...string) (*exec.Cmd, error) {
	switch strings.ToLower(filepath.Ext(exe)) {
	case ".cmd", ".bat":
	default:
		return exec.CommandContext(ctx, exe, args...), nil
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		return nil, err
	}
	m := shimScriptRe.FindSubmatch(data)
	if m == nil {
		return nil, fmt.Errorf("cannot resolve the script behind %s", exe)
	}
	dir := filepath.Dir(exe)
	sep := string(filepath.Separator)
	script := shimDirRe.ReplaceAllLiteralString(string(m[1]), dir+sep)
	script = strings.NewReplacer(`\`, sep, "/", sep).Replace(script)
	if !filepath.IsAbs(script) {
		script = filepath.Join(dir, script)
	}
	node := os.Getenv("ALCOVE_NODE")
	if node == "" {
		if node, err = exec.LookPath("node"); err != nil {
			return nil, fmt.Errorf("node not found for %s: %w", exe, err)
		}
	}
	return exec.CommandContext(ctx, node, append([]string{filepath.Clean(script)}, args...)...), nil
}
