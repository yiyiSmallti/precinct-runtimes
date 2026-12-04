package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstallKeepsActiveVersionAfterFailedDownload(t *testing.T) {
	s := store{dataDir: t.TempDir(), provider: "codex", command: "codex"}
	const platform = "test-platform"
	const member = "bin/codex"
	const original = "original fixture binary"

	var archive bytes.Buffer
	zw := zip.NewWriter(&archive)
	entry, err := zw.Create(member)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprint(entry, original); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/complete":
			_, _ = w.Write(archive.Bytes())
		case "/incomplete":
			w.Header().Set("Content-Length", fmt.Sprint(archive.Len()))
			_, _ = w.Write(archive.Bytes()[:archive.Len()/2])
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	valid := asset{URL: srv.URL + "/complete", SHA256: fmt.Sprintf("%x", sha256.Sum256(archive.Bytes())), Format: "zip", Member: member}
	if err := s.install(t.Context(), release{Version: "1.0.0", Assets: map[string]asset{platform: valid}}, platform); err != nil {
		t.Fatal(err)
	}
	active, err := s.current()
	if err != nil || active.Version != "1.0.0" {
		t.Fatalf("active version after install: %+v, error: %v", active, err)
	}
	pointerPath := filepath.Join(s.rootPath(), pointerName)
	previous, err := os.ReadFile(pointerPath)
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name, url, sha256, wantError string
	}{
		{"checksum mismatch", valid.URL, fmt.Sprintf("%x", sha256.Sum256([]byte("other release"))), "SHA-256 mismatch"},
		{"incomplete download", srv.URL + "/incomplete", valid.SHA256, "could not save the release download"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			candidate := valid
			candidate.URL = tc.url
			candidate.SHA256 = tc.sha256
			err := s.install(t.Context(), release{Version: "2.0.0", Assets: map[string]asset{platform: candidate}}, platform)
			if err == nil || !strings.Contains(err.Error(), tc.wantError) {
				t.Fatalf("install error = %v, want %q", err, tc.wantError)
			}
			current, err := os.ReadFile(pointerPath)
			if err != nil || !bytes.Equal(current, previous) {
				t.Fatalf("active pointer changed: %q, error: %v", current, err)
			}
			resolved, err := s.current()
			if err != nil || resolved != active {
				t.Fatalf("active version after failed install: %+v, error: %v", resolved, err)
			}
			contents, err := os.ReadFile(resolved.absolute)
			if err != nil || string(contents) != original {
				t.Fatalf("active binary changed: %q, error: %v", contents, err)
			}
			entries, err := os.ReadDir(s.rootPath())
			if err != nil {
				t.Fatal(err)
			}
			for _, entry := range entries {
				name := entry.Name()
				if entry.IsDir() && name != active.folder || strings.HasPrefix(name, ".current-") {
					t.Errorf("failed install left %q", name)
				}
			}
		})
	}
}
