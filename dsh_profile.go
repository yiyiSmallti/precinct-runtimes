package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const dshBridge = "@precinct/alcove-bridge"

var dshPackageName = regexp.MustCompile(`^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$`)

func validDSHPackage(name string) bool {
	// These two packages come from the SDK template and remain runtime-owned.
	if !dshPackageName.MatchString(name) || name == "node_modules" || name == "@deepseek-ai/dsh-base" || name == "@deepseek-ai/dsh-sdk-app" {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if !filepath.IsLocal(part) || strings.HasSuffix(part, ".") {
			return false
		}
	}
	return true
}

type dshBundle struct {
	Name, Version string
	Engines       struct{ DSH string }
	DSH           struct{ Bundle struct{ Patch string } }

	Dependencies         map[string]string
	OptionalDependencies map[string]string
	PeerDependencies     map[string]string
	source               string
}

func dshBundles(pkgRoot, version string, dirs []string) ([]dshBundle, error) {
	var result []dshBundle
	seen := map[string]bool{}
	for i, dir := range append([]string{filepath.Join(pkgRoot, "bridge")}, dirs...) {
		if !filepath.IsAbs(dir) {
			return nil, errors.New("expected an absolute plugin package directory")
		}
		src, err := os.OpenRoot(dir)
		if err != nil {
			return nil, err
		}
		raw, err := src.ReadFile("package.json")
		src.Close()
		if err != nil {
			return nil, err
		}
		var p dshBundle
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, fmt.Errorf("read %s package.json: %w", dir, err)
		}
		patch := strings.TrimPrefix(p.DSH.Bundle.Patch, "./")
		if i != 0 && patch == "" {
			continue
		}
		if !validDSHPackage(p.Name) || (i == 0 && p.Name != dshBridge) || seen[p.Name] {
			return nil, fmt.Errorf("invalid or duplicate dsh bundle name %q", p.Name)
		}
		seen[p.Name] = true
		if p.Version == "" || !fs.ValidPath(patch) || patch == "." || strings.ContainsAny(patch, "\\:") {
			return nil, fmt.Errorf("invalid version or patch in %s", p.Name)
		}
		ok, err := dshVersionSatisfies(version, p.Engines.DSH)
		if err != nil || !ok || p.Engines.DSH == "" {
			if i == 0 {
				return nil, fmt.Errorf("bridge requires dsh %q (have %s)", p.Engines.DSH, version)
			}
			fmt.Fprintf(os.Stderr, "skipping %s: engines.dsh %q does not admit %s\n", p.Name, p.Engines.DSH, version)
			continue
		}
		if len(p.Dependencies)+len(p.OptionalDependencies)+len(p.PeerDependencies) != 0 {
			return nil, fmt.Errorf("%s: dsh bundles must be self-contained", p.Name)
		}
		info, err := os.Lstat(filepath.Join(dir, patch))
		if err != nil || !info.Mode().IsRegular() {
			return nil, fmt.Errorf("%s: missing regular patch file", p.Name)
		}
		p.source = filepath.Clean(dir)
		result = append(result, p)
	}
	return result, nil
}

func syncDSHProfile(profile *os.Root, pkgRoot, version string, dirs []string, dump func() error) error {
	if err := recoverDSHChanges(profile); err != nil {
		return err
	}
	bundles, err := dshBundles(pkgRoot, version, dirs)
	if err != nil {
		return err
	}
	raw, err := profile.ReadFile("package.json")
	if err != nil {
		return err
	}
	var manifest map[string]any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&manifest); err != nil {
		return err
	}
	before, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	dsh, _ := manifest["dsh"].(map[string]any)
	config, _ := dsh["profile"].(map[string]any)
	order, ok := config["bundles"].([]any)
	if !ok {
		return errors.New("dsh profile has no bundle list")
	}
	deps, ok := manifest["dependencies"].(map[string]any)
	if !ok {
		if manifest["dependencies"] != nil {
			return errors.New("invalid profile dependencies")
		}
		deps = map[string]any{}
		manifest["dependencies"] = deps
	}
	owned := map[string]bool{dshBridge: true}
	if marker, exists := manifest["alcoveManagedBundles"]; exists {
		list, ok := marker.([]any)
		if !ok {
			return errors.New("invalid managed dsh bundle list")
		}
		for _, v := range list {
			name, _ := v.(string)
			if !validDSHPackage(name) {
				return errors.New("invalid managed dsh bundle")
			}
			owned[name] = true
		}
	} else {
		// Legacy Alcove installed each enabled plugin from plugins/packages/*.tgz.
		// The recorded absolute path may still refer to a different installation.
		for name, spec := range deps {
			s, _ := spec.(string)
			s = strings.ReplaceAll(s, "\\", "/")
			if strings.HasPrefix(s, "file:") && strings.Contains(s, "/plugins/packages/") && strings.HasSuffix(s, ".tgz") && validDSHPackage(name) {
				owned[name] = true
			}
		}
	}
	wanted := map[string]dshBundle{}
	var names []string
	for _, b := range bundles {
		wanted[b.Name] = b
		names = append(names, b.Name)
	}
	var ordered []string
	for _, value := range order {
		name, ok := value.(string)
		if !ok {
			return errors.New("invalid dsh bundle list entry")
		}
		if _, replace := wanted[name]; !replace && !owned[name] {
			ordered = append(ordered, name)
		}
	}
	tx, err := newDSHChanges(profile)
	if err != nil {
		return err
	}
	defer tx.discardStaging()
	for name := range owned {
		if _, keep := wanted[name]; !keep {
			delete(deps, name)
			if err := tx.remove(filepath.Join("node_modules", name)); err != nil {
				return err
			}
		}
	}
	for _, b := range bundles {
		target := filepath.Join("node_modules", b.Name)
		spec := "file:" + filepath.ToSlash(b.source)
		if err := tx.checkParent(target, true); err != nil {
			return err
		}
		var installed dshBundle
		info, err := profile.Lstat(target)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err == nil && info.IsDir() && deps[b.Name] == spec {
			have, err := profile.ReadFile(filepath.Join(target, "package.json"))
			if err == nil {
				_ = json.Unmarshal(have, &installed)
			}
		}
		if installed.Name != b.Name || installed.Version != b.Version {
			if err := tx.copyBundle(target, b.source); err != nil {
				return err
			}
		}
		deps[b.Name] = spec
	}
	config["bundles"] = append(ordered, names...)
	manifest["alcoveManagedBundles"] = names
	for _, f := range dshMetadata[1:] {
		if err := updateDSHLock(tx, f, owned, bundles); err != nil {
			return err
		}
	}
	after, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	if !bytes.Equal(before, after) {
		var formatted bytes.Buffer
		if err := json.Indent(&formatted, after, "", "  "); err != nil {
			return err
		}
		if err := tx.write("package.json", append(formatted.Bytes(), '\n')); err != nil {
			return err
		}
	}
	return tx.apply(dump)
}

var dshMetadata = []string{"package.json", "pnpm-lock.yaml", filepath.Join("node_modules", ".pnpm", "lock.yaml"), filepath.Join("node_modules", ".modules.yaml")}

func dshChangeTarget(name string) bool {
	return slices.Contains(dshMetadata, name) || strings.HasPrefix(filepath.ToSlash(name), "node_modules/") && validDSHPackage(strings.TrimPrefix(filepath.ToSlash(name), "node_modules/"))
}
