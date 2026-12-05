package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strings"
)

const (
	maxTreeMembers = 100_000
	maxTreeBytes   = 1 << 30
	maxZIPMetadata = 32 << 20
)

type treeExtractor struct {
	root      *os.Root
	entry     string
	found     bool
	bytesLeft int64
	// Parents may be implicit before their directory header appears.
	dirs map[string]bool // true after an explicit header
}

func extractTree(ctx context.Context, a asset, archive *os.File, dest *os.Root) error {
	tree := treeExtractor{root: dest, entry: a.Entry, bytesLeft: maxTreeBytes, dirs: make(map[string]bool)}
	var err error
	switch a.Format {
	case "zip":
		err = tree.unzip(ctx, archive)
	case "tar.gz":
		err = tree.untar(ctx, archive)
	default:
		return errors.New("unsupported tree archive")
	}
	if err != nil {
		return err
	}
	if !tree.found {
		return errors.New("entry missing from tree archive")
	}
	return nil
}

func (t *treeExtractor) mkdir(name string, explicit bool) error {
	if name == "." {
		return nil
	}
	if declared, ok := t.dirs[name]; ok {
		if declared && explicit {
			return fmt.Errorf("duplicate tree directory %q", name)
		}
		t.dirs[name] = declared || explicit
		return nil
	}
	if err := t.mkdir(path.Dir(name), false); err != nil {
		return err
	}
	if len(t.dirs) >= maxTreeMembers {
		return errors.New("tree has too many directories")
	}
	if err := t.root.Mkdir(name, 0o700); err != nil {
		return err
	}
	t.dirs[name] = explicit
	return nil
}

func (t *treeExtractor) write(ctx context.Context, name string, mode os.FileMode, size int64, src io.Reader) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	name = strings.TrimPrefix(name, "./")
	if mode.IsDir() {
		name = strings.TrimSuffix(name, "/")
	}
	if !validTreePath(name) {
		return fmt.Errorf("invalid tree member path %q", name)
	}
	switch mode.Type() {
	case os.ModeDir:
		if size != 0 {
			return errors.New("nonempty tree directory entry")
		}
		return t.mkdir(name, true)
	case 0:
	default:
		return fmt.Errorf("unsupported tree member type for %q", name)
	}
	if size < 0 || size > maxExecutable || size > t.bytesLeft {
		return errors.New("tree exceeds extraction size limits")
	}
	perm := os.FileMode(0o600)
	if mode.Perm()&0o111 != 0 {
		perm = 0o700
	}
	if name == t.entry && (size == 0 || !runnableMode(name, perm, true)) {
		return errors.New("tree entry is empty or not runnable")
	}
	if err := t.mkdir(path.Dir(name), false); err != nil {
		return err
	}
	f, err := t.root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return err
	}
	n, err := io.Copy(f, io.LimitReader(cancelReader{ctx, src}, size+1))
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if n != size {
		return errors.New("tree member size mismatch")
	}
	t.bytesLeft -= n
	if name == t.entry {
		t.found = true
	}
	return nil
}

// archive/zip materializes the central directory before exposing the member count.
// Limit metadata reads during construction, then let it read member bodies normally.
type zipMetadataReader struct {
	io.ReaderAt
	remaining int64
}

func (r *zipMetadataReader) ReadAt(p []byte, off int64) (int, error) {
	if r.remaining >= 0 && int64(len(p)) > r.remaining {
		return 0, errors.New("ZIP metadata exceeds size limit")
	}
	n, err := r.ReaderAt.ReadAt(p, off)
	if r.remaining >= 0 {
		r.remaining -= int64(n)
	}
	return n, err
}

func (t *treeExtractor) unzip(ctx context.Context, archive *os.File) error {
	fi, err := archive.Stat()
	if err != nil {
		return err
	}
	r := &zipMetadataReader{ReaderAt: archive, remaining: maxZIPMetadata}
	z, err := zip.NewReader(r, fi.Size())
	if err != nil {
		return err
	}
	if len(z.File) > maxTreeMembers {
		return errors.New("ZIP has too many tree entries")
	}
	r.remaining = -1
	for _, f := range z.File {
		if f.UncompressedSize64 > uint64(t.bytesLeft) {
			return errors.New("ZIP exceeds tree size limit")
		}
		src, err := f.Open()
		if err != nil {
			return err
		}
		err = t.write(ctx, f.Name, f.Mode(), int64(f.UncompressedSize64), src)
		if err = errors.Join(err, src.Close()); err != nil {
			return err
		}
	}
	return nil
}

func (t *treeExtractor) untar(ctx context.Context, archive *os.File) error {
	gz, err := gzip.NewReader(archive)
	if err != nil {
		return err
	}
	defer gz.Close()
	// Include headers, padding and trailing gzip data in the stream budget.
	limited := &io.LimitedReader{R: cancelReader{ctx, gz}, N: maxExpandedTar + 1}
	tr := tar.NewReader(limited)
	for count := 0; ; count++ {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		if count >= maxTreeMembers {
			return errors.New("TAR has too many tree entries")
		}
		switch h.Typeflag {
		case tar.TypeReg, tar.TypeRegA, tar.TypeDir:
		default:
			return fmt.Errorf("unsupported TAR member type for %q", h.Name)
		}
		if err := t.write(ctx, h.Name, h.FileInfo().Mode(), h.Size, tr); err != nil {
			return err
		}
	}
	if _, err := io.Copy(io.Discard, limited); err != nil {
		return err
	}
	if limited.N == 0 {
		return errors.New("TAR exceeds the expanded size limit")
	}
	return nil
}
