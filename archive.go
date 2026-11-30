package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

const (
	maxDownload    = 512 << 20
	maxExecutable  = 512 << 20
	maxExpandedTar = 1024 << 20
	maxMembers     = 20000
)

func download(ctx context.Context, a asset, dest *os.File) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.URL, nil)
	if err != nil {
		return errors.New("could not request release download")
	}
	req.Header.Set("Accept-Encoding", "identity")
	client := http.Client{
		Timeout: 6 * time.Minute,
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if len(via) >= 5 || !downloadURL(next.URL, via[0].URL.Scheme == "http") {
				return errors.New("release download redirect refused")
			}
			return nil
		},
	}
	response, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("release download failed")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("release download returned HTTP %d", response.StatusCode)
	}
	if response.ContentLength > maxDownload {
		return errors.New("release archive exceeds the download size limit")
	}
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(dest, hash), io.LimitReader(response.Body, maxDownload+1))
	if err != nil {
		return errors.New("could not save the release download")
	}
	if n > maxDownload {
		return errors.New("release archive exceeds the download size limit")
	}
	if !strings.EqualFold(fmt.Sprintf("%x", hash.Sum(nil)), a.SHA256) {
		return errors.New("release archive SHA-256 mismatch")
	}
	_, err = dest.Seek(0, io.SeekStart)
	return err
}

func extract(ctx context.Context, a asset, archive *os.File, dest io.Writer) error {
	member, _ := archivePath(a.Member)
	switch a.Format {
	case "zip":
		return extractZIP(ctx, member, archive, dest)
	case "tar.gz":
		return extractTarGz(ctx, member, archive, dest)
	default:
		return errors.New("unsupported release archive")
	}
}

func extractZIP(ctx context.Context, member string, archive *os.File, dest io.Writer) error {
	fi, err := archive.Stat()
	if err != nil {
		return err
	}
	z, err := zip.NewReader(archive, fi.Size())
	if err != nil {
		return err
	}
	if len(z.File) > maxMembers {
		return errors.New("ZIP has too many entries")
	}
	var match *zip.File
	for _, file := range z.File {
		name, ok := archivePath(file.Name)
		if !ok || name != member {
			continue
		}
		if match != nil {
			return errors.New("duplicate executable in ZIP")
		}
		if !file.Mode().IsRegular() || file.UncompressedSize64 > maxExecutable {
			return errors.New("invalid executable entry in ZIP")
		}
		match = file
	}
	if match == nil {
		return errors.New("executable entry missing from ZIP")
	}
	src, err := match.Open()
	if err != nil {
		return err
	}
	defer src.Close()
	return copyExecutable(ctx, dest, src, int64(match.UncompressedSize64))
}

func extractTarGz(ctx context.Context, member string, archive *os.File, dest io.Writer) error {
	gz, err := gzip.NewReader(archive)
	if err != nil {
		return err
	}
	defer gz.Close()
	limited := &io.LimitedReader{R: cancelReader{ctx, gz}, N: maxExpandedTar + 1}
	t := tar.NewReader(limited)
	found := false
	for count := 0; ; count++ {
		h, err := t.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		if count >= maxMembers {
			return errors.New("TAR has too many entries")
		}
		name, ok := archivePath(h.Name)
		if !ok || name != member {
			continue
		}
		if found {
			return errors.New("duplicate executable in TAR")
		}
		if h.Typeflag != tar.TypeReg && h.Typeflag != tar.TypeRegA {
			return errors.New("invalid executable entry in TAR")
		}
		if err := copyExecutable(ctx, dest, t, h.Size); err != nil {
			return err
		}
		found = true
	}
	if _, err := io.Copy(io.Discard, limited); err != nil {
		return err
	}
	if limited.N == 0 {
		return errors.New("TAR exceeds the expanded size limit")
	}
	if !found {
		return errors.New("executable entry missing from TAR")
	}
	return nil
}

func copyExecutable(ctx context.Context, dest io.Writer, src io.Reader, size int64) error {
	if size <= 0 || size > maxExecutable {
		return errors.New("executable entry exceeds size limits or is empty")
	}
	n, err := io.Copy(dest, io.LimitReader(cancelReader{ctx, src}, size+1))
	if err != nil {
		return err
	}
	if n != size {
		return errors.New("executable entry size mismatch")
	}
	return nil
}

type cancelReader struct {
	ctx context.Context
	io.Reader
}

func (r cancelReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}
