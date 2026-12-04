package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// Legacy profiles have pnpm v9 lockfiles. Directory resolutions do not carry
// the tarball's integrity or package version; the importer still uses file:.
func updateDSHLock(tx *dshChanges, name string, owned map[string]bool, bundles []dshBundle) error {
	if err := tx.checkParent(name, false); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	info, err := tx.root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("invalid dsh profile metadata: %s", name)
	}
	raw, err := tx.root.ReadFile(name)
	if err != nil {
		return err
	}
	var doc map[string]any
	if err := yaml.Unmarshal(raw, &doc); err != nil || doc == nil {
		return fmt.Errorf("invalid pnpm metadata in %s", name)
	}
	before, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	ids := map[string]bool{}
	for key := range owned {
		ids[key] = true
	}
	for _, b := range bundles {
		ids[b.Name] = true
	}
	var deps, packages, snapshots, hoists map[string]any
	if filepath.Base(name) == ".modules.yaml" {
		hoists, err = dshLockMap(doc, "hoistedLocations")
	} else {
		if fmt.Sprint(doc["lockfileVersion"]) != "9.0" {
			return fmt.Errorf("unsupported pnpm lockfile version in %s", name)
		}
		deps, err = dshLockMap(doc, "importers", ".", "dependencies")
		if err == nil {
			packages, err = dshLockMap(doc, "packages")
		}
		if err == nil {
			snapshots, err = dshLockMap(doc, "snapshots")
		}
	}
	if err != nil {
		return err
	}
	for id := range ids {
		delete(deps, id)
		for _, section := range []map[string]any{packages, snapshots, hoists} {
			for key := range section {
				if strings.HasPrefix(key, id+"@file:") {
					delete(section, key)
				}
			}
		}
	}
	for _, b := range bundles {
		rel, err := filepath.Rel(tx.root.Name(), b.source)
		if err != nil {
			// A Windows profile and plugin installation can be on different drives.
			rel = b.source
		}
		rel = filepath.ToSlash(rel)
		version := "file:" + rel
		key := b.Name + "@" + version
		if hoists != nil {
			hoists[key] = []string{"node_modules/" + b.Name}
			continue
		}
		deps[b.Name] = map[string]string{"specifier": "file:" + filepath.ToSlash(b.source), "version": version}
		packages[key] = map[string]any{"resolution": map[string]string{"type": "directory", "directory": rel}, "engines": map[string]string{"dsh": b.Engines.DSH}}
		snapshots[key] = map[string]any{}
	}
	after, err := json.Marshal(doc)
	if err != nil || bytes.Equal(before, after) {
		return err
	}
	if json.Valid(raw) {
		after, err = json.MarshalIndent(doc, "", "  ")
		after = append(after, '\n')
	} else {
		after, err = yaml.Marshal(doc)
	}
	if err != nil {
		return err
	}
	return tx.write(name, after)
}

func dshLockMap(doc map[string]any, keys ...string) (map[string]any, error) {
	for _, key := range keys {
		if doc[key] == nil {
			doc[key] = map[string]any{}
		}
		child, ok := doc[key].(map[string]any)
		if !ok {
			return nil, fmt.Errorf("invalid pnpm mapping %q", key)
		}
		doc = child
	}
	return doc, nil
}
