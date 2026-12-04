package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Stage only the files and packages we own. Keeping the originals until the
// real dump succeeds also permits recovery if the sidecar is killed mid-sync.
const dshStaging = ".alcove-dsh-staging"
const dshPending = ".alcove-dsh-pending"

type dshChange struct {
	Target      string
	HadOriginal bool
	Delete      bool
}

type dshChanges struct {
	root    *os.Root
	changes []dshChange
}

func newDSHChanges(root *os.Root) (*dshChanges, error) {
	if err := root.Mkdir(dshStaging, 0700); err != nil {
		return nil, err
	}
	return &dshChanges{root: root}, nil
}

func (tx *dshChanges) discardStaging() { _ = tx.root.RemoveAll(dshStaging) }

func (tx *dshChanges) checkParent(target string, create bool) error {
	if !dshChangeTarget(target) {
		return errors.New("invalid dsh profile change target")
	}
	parent := filepath.Dir(target)
	if parent == "." {
		return nil
	}
	path := ""
	for _, part := range strings.Split(parent, string(filepath.Separator)) {
		path = filepath.Join(path, part)
		if create {
			if err := tx.root.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
				return err
			}
		}
		info, err := tx.root.Lstat(path)
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return fmt.Errorf("invalid profile directory %s", path)
		}
	}
	return nil
}

func (tx *dshChanges) stage(target string, remove bool) (string, error) {
	if err := tx.checkParent(target, !remove); err != nil {
		if remove && errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	_, err := tx.root.Lstat(target)
	exists := err == nil
	if !exists && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if remove && !exists {
		return "", nil
	}
	path := filepath.Join(dshStaging, "new-"+strconv.Itoa(len(tx.changes)))
	tx.changes = append(tx.changes, dshChange{target, exists, remove})
	return path, nil
}

func (tx *dshChanges) remove(target string) error {
	_, err := tx.stage(target, true)
	return err
}

func (tx *dshChanges) write(target string, data []byte) error {
	path, err := tx.stage(target, false)
	if err != nil {
		return err
	}
	return tx.root.WriteFile(path, data, 0600)
}

func (tx *dshChanges) copyBundle(target, src string) error {
	path, err := tx.stage(target, false)
	if err != nil {
		return err
	}
	source, err := os.OpenRoot(src)
	if err != nil {
		return err
	}
	defer source.Close()
	tree := source.FS()
	if err := fs.WalkDir(tree, ".", func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() && !d.Type().IsRegular() {
			return fmt.Errorf("unsupported bundle entry in %s: %s", src, d.Name())
		}
		return nil
	}); err != nil {
		return err
	}
	return os.CopyFS(filepath.Join(tx.root.Name(), path), tree)
}

func (tx *dshChanges) apply(dump func() error) error {
	if len(tx.changes) == 0 {
		return dump()
	}
	data, err := json.Marshal(tx.changes)
	if err != nil {
		return err
	}
	if err := tx.root.WriteFile(filepath.Join(dshStaging, "changes.json"), data, 0600); err != nil {
		return err
	}
	if err := tx.root.Rename(dshStaging, dshPending); err != nil {
		return err
	}
	for i, change := range tx.changes {
		if change.HadOriginal {
			err = tx.root.Rename(change.Target, filepath.Join(dshPending, "old-"+strconv.Itoa(i)))
			if err != nil {
				break
			}
		}
		if !change.Delete {
			err = tx.root.Rename(filepath.Join(dshPending, "new-"+strconv.Itoa(i)), change.Target)
			if err != nil {
				break
			}
		}
	}
	if err == nil {
		err = dump()
	}
	if err == nil {
		// A completed rename makes cleanup safe across an interrupted RemoveAll.
		err = tx.root.Rename(dshPending, dshStaging)
	}
	if err != nil {
		return errors.Join(err, recoverDSHChanges(tx.root))
	}
	return nil
}

func recoverDSHChanges(root *os.Root) error {
	if err := root.RemoveAll(dshStaging); err != nil {
		return err
	}
	pending, err := openDirectory(root, dshPending, false)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	raw, err := pending.ReadFile("changes.json")
	pending.Close()
	if err != nil {
		return err
	}
	tx := dshChanges{root: root}
	if err := json.Unmarshal(raw, &tx.changes); err != nil {
		return err
	}
	for i := len(tx.changes) - 1; i >= 0; i-- {
		change := tx.changes[i]
		if err := tx.checkParent(change.Target, false); err != nil {
			return err
		}
		old := filepath.Join(dshPending, "old-"+strconv.Itoa(i))
		if change.HadOriginal {
			if _, err := root.Lstat(old); errors.Is(err, os.ErrNotExist) {
				continue // Original was never moved, or was already restored.
			} else if err != nil {
				return err
			}
		}
		if err := root.RemoveAll(change.Target); err != nil {
			return err
		}
		if change.HadOriginal {
			if err := root.Rename(old, change.Target); err != nil {
				return err
			}
		}
	}
	if err := root.Rename(dshPending, dshStaging); err != nil {
		return err
	}
	return root.RemoveAll(dshStaging)
}
