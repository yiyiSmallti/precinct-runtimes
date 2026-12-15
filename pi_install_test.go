package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// Pi ships resources alongside its executable. macOS wraps the distribution
// in a pi/ directory, while Windows puts everything at the root of the ZIP.
func TestPiReleaseInstall(t *testing.T) {
	pins, err := decodeJSON[map[string]release](releasesJSON)
	if err != nil {
		t.Fatal(err)
	}
	for _, platform := range []string{"darwin-arm64", "darwin-amd64", "windows-amd64"} {
		t.Run(platform, func(t *testing.T) {
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			var archive bytes.Buffer
			entry := "pi/pi"
			if platform == "windows-amd64" {
				entry = "pi.exe"
				zw := zip.NewWriter(&archive)
				for _, name := range []string{entry, "theme/dark.json"} {
					h := &zip.FileHeader{Name: name}
					h.SetMode(0o755)
					w, err := zw.CreateHeader(h)
					must(err)
					_, err = w.Write([]byte(name))
					must(err)
				}
				must(zw.Close())
			} else {
				gz := gzip.NewWriter(&archive)
				tw := tar.NewWriter(gz)
				must(tw.WriteHeader(&tar.Header{Name: "pi/", Typeflag: tar.TypeDir, Mode: 0o755}))
				for _, name := range []string{"pi/theme/dark.json", entry} {
					must(tw.WriteHeader(&tar.Header{Name: name, Mode: 0o755, Size: int64(len(name))}))
					_, err := tw.Write([]byte(name))
					must(err)
				}
				must(tw.Close())
				must(gz.Close())
			}

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				_, _ = w.Write(archive.Bytes())
			}))
			defer srv.Close()
			pin := pins["pi"]
			a := pin.Assets[platform]
			a.URL, a.SHA256 = srv.URL, fmt.Sprintf("%x", sha256.Sum256(archive.Bytes()))
			must(a.validate())
			pin.Assets[platform] = a
			s := store{dataDir: t.TempDir(), provider: "pi", command: "pi"}
			must(s.install(t.Context(), pin, platform))
			cur, err := s.current()
			must(err)
			if cur.Executable != cur.folder+"/"+entry {
				t.Fatalf("unexpected Pi executable %q", cur.Executable)
			}
			for _, name := range []string{entry, filepath.Join(filepath.Dir(entry), "theme", "dark.json")} {
				got, err := os.ReadFile(filepath.Join(s.rootPath(), cur.folder, name))
				must(err)
				if string(got) != filepath.ToSlash(name) {
					t.Errorf("unexpected contents for %s: %q", name, got)
				}
			}
		})
	}
}
