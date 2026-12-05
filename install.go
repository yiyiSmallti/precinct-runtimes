package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

const pointerName = "current.json"

var (
	unusedScratch = regexp.MustCompile(`^\.(stage|current)-[0-9a-f]{32}$`)
	managedFolder = regexp.MustCompile(`^([0-9A-Za-z][0-9A-Za-z._+-]{0,79})-([0-9a-f]{8}|[0-9a-f]{32})$`)
)

type pointer struct {
	Version    string `json:"version"`
	Executable string `json:"executable"`
}

type installation struct {
	pointer
	absolute string
	folder   string
}

type store struct {
	dataDir  string
	provider string
	command  string
}

func (s store) rootPath() string {
	return filepath.Join(s.dataDir, "managed-runtime", s.provider)
}

func (s store) statePath() string {
	return filepath.Join(s.dataDir, "runtimes", s.provider)
}

func (s store) open(create bool) (*os.Root, error) {
	if create {
		if err := os.MkdirAll(s.dataDir, 0o700); err != nil {
			return nil, err
		}
	}
	root, err := os.OpenRoot(s.dataDir)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	managed, err := openDirectory(root, "managed-runtime", create)
	if err != nil {
		return nil, err
	}
	defer managed.Close()
	return openDirectory(managed, s.provider, create)
}

func openDirectory(root *os.Root, name string, create bool) (*os.Root, error) {
	if create {
		if err := root.Mkdir(name, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
	}
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%s is not a managed directory", name)
	}
	return root.OpenRoot(name)
}

func (s store) exeName() string {
	if runtime.GOOS == "windows" {
		return s.command + ".exe"
	}
	return s.command
}

func (s store) current() (installation, error) {
	root, err := s.open(false)
	if errors.Is(err, os.ErrNotExist) {
		return installation{}, nil
	}
	if err != nil {
		return installation{}, err
	}
	defer root.Close()
	return s.readPointer(root)
}

func (s store) readPointer(root *os.Root) (installation, error) {
	info, err := root.Lstat(pointerName)
	if errors.Is(err, os.ErrNotExist) {
		return installation{}, nil
	}
	if err != nil {
		return installation{}, err
	}

	const maxPointer = 32 << 10 // Includes a JSON-escaped tree entry path.
	if !info.Mode().IsRegular() || info.Size() > maxPointer {
		return installation{}, errors.New("invalid current.json file")
	}
	file, err := root.Open(pointerName)
	if err != nil {
		return installation{}, err
	}
	defer file.Close()
	b, err := io.ReadAll(io.LimitReader(file, maxPointer+1))
	if err != nil {
		return installation{}, err
	}
	p, err := decodeJSON[pointer](b)
	folder, exe, ok := strings.Cut(p.Executable, "/")
	parts := managedFolder.FindStringSubmatch(folder)
	versioned := parts != nil && parts[1] == p.Version
	tree := versioned && len(parts[2]) == 8
	if err != nil || len(b) > maxPointer || !ok || !versionPattern.MatchString(p.Version) ||
		(folder != p.Version && !versioned) ||
		(tree && !validTreePath(exe)) || (!tree && exe != s.exeName()) {
		return installation{}, errors.New("invalid executable pointer in current.json")
	}

	verDir, err := openDirectory(root, folder, false)
	if err != nil {
		return installation{}, fmt.Errorf("open installed version: %w", err)
	}
	defer verDir.Close()
	for dir := path.Dir(exe); dir != "."; dir = path.Dir(dir) {
		parent, err := verDir.Lstat(dir)
		if err != nil {
			return installation{}, err
		}
		if !parent.IsDir() {
			return installation{}, errors.New("invalid directory in tree entry path")
		}
	}
	info, err = verDir.Lstat(exe)
	if err != nil {
		return installation{}, fmt.Errorf("locate installed executable: %w", err)
	}
	if !info.Mode().IsRegular() || !runnableMode(exe, info.Mode(), tree) {
		return installation{}, errors.New("current executable is not a runnable regular file")
	}
	return installation{p, filepath.Join(s.rootPath(), folder, exe), folder}, nil
}

func runnableMode(name string, mode os.FileMode, tree bool) bool {
	return runtime.GOOS == "windows" || mode.Perm()&0o100 != 0 || (tree && strings.HasSuffix(name, ".js"))
}

func (s store) install(ctx context.Context, r release, platform string) error {
	a, ok := r.Assets[platform]
	if !ok {
		return fmt.Errorf("no release for %s", platform)
	}
	root, err := s.open(true)
	if err != nil {
		return err
	}
	defer root.Close()
	lock, err := lockStore(root)
	if err != nil {
		return err
	}
	defer lock.Close()

	previous, err := s.readPointer(root)
	if err != nil {
		return err
	}

	var nonce [16]byte
	rand.Read(nonce[:])
	suffix := hex.EncodeToString(nonce[:])
	scratch := ".stage-" + suffix
	folder := r.Version + "-" + suffix
	entry := s.exeName()
	if a.Tree {
		folder = r.Version + "-" + suffix[:8]
		entry = a.Entry
	}
	if err := root.Mkdir(scratch, 0o700); err != nil {
		return err
	}
	defer root.RemoveAll(scratch)
	if err := s.stage(ctx, root, a, scratch); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := root.Rename(filepath.Join(scratch, "payload"), folder); err != nil {
		return err
	}
	p := pointer{Version: r.Version, Executable: folder + "/" + entry}
	if err := writePointer(root, p, suffix); err != nil {
		root.RemoveAll(folder)
		return fmt.Errorf("activate verified executable: %w", err)
	}
	if err := pruneVersions(root, folder, previous.folder); err != nil {
		return fmt.Errorf("new version is active, but older versions could not be cleaned up: %w", err)
	}
	return nil
}

func (s store) stage(ctx context.Context, root *os.Root, a asset, dirname string) error {
	stage, err := root.OpenRoot(dirname)
	if err != nil {
		return err
	}
	defer stage.Close()
	payload, err := openDirectory(stage, "payload", true)
	if err != nil {
		return err
	}
	defer payload.Close()
	archive, err := stage.OpenFile("download", os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	err = download(ctx, a, archive)
	if err == nil {
		if a.Tree {
			err = extractTree(ctx, a, archive, payload)
		} else {
			err = writeNewFile(payload, s.exeName(), 0o700, func(dest io.Writer) error {
				return extract(ctx, a, archive, dest)
			})
		}
	}
	if closeErr := archive.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return stage.Remove("download")
}

func writeNewFile(root *os.Root, name string, mode os.FileMode, write func(io.Writer) error) error {
	file, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	err = write(file)
	if err == nil {
		err = file.Sync()
	}
	return errors.Join(err, file.Close())
}

func writePointer(root *os.Root, p pointer, suffix string) error {
	temp := ".current-" + suffix
	defer root.Remove(temp)
	if err := writeNewFile(root, temp, 0o600, func(w io.Writer) error {
		return json.NewEncoder(w).Encode(p)
	}); err != nil {
		return err
	}
	return root.Rename(temp, pointerName)
}

func (s store) remove() error {
	root, err := s.open(false)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	lock, err := lockStore(root)
	if err != nil {
		return err
	}
	defer lock.Close()

	info, err := root.Lstat(pointerName)
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return err
	case !info.Mode().IsRegular():
		return errors.New("current.json is not a regular file")
	default:
		if err := root.Remove(pointerName); err != nil {
			return err
		}
	}
	if err := pruneVersions(root, "", ""); err != nil {
		return fmt.Errorf("runtime is inactive, but files could not be removed: %w", err)
	}
	return nil
}

func pruneVersions(root *os.Root, keep, previous string) error {
	directory, err := root.Open(".")
	if err != nil {
		return err
	}
	defer directory.Close()
	entries, err := directory.ReadDir(-1)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if name != keep && name != previous && (managedFolder.MatchString(name) || unusedScratch.MatchString(name)) {
			err = errors.Join(err, root.RemoveAll(name))
		}
	}
	return err
}
