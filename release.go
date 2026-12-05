package main

import (
	"bytes"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

//go:embed releases.json
var releasesJSON []byte

var versionPattern = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z._+-]{0,79}$`)

type release struct {
	Version string           `json:"version"`
	Assets  map[string]asset `json:"assets"`
}

type asset struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Format string `json:"format"`
	Member string `json:"member,omitempty"`
	Tree   bool   `json:"tree,omitempty"`
	Entry  string `json:"entry,omitempty"`
}

func decodeJSON[T any](data []byte) (T, error) {
	var value T
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err := d.Decode(&value); err != nil {
		return value, err
	}
	if err := d.Decode(new(any)); err != io.EOF {
		return value, errors.New("unexpected data after JSON value")
	}
	return value, nil
}

func loadReleases(providers map[string]provider) (map[string]release, error) {
	raw := releasesJSON
	if override := os.Getenv("ALCOVE_RUNTIME_RELEASES_FILE"); override != "" {
		b, err := os.ReadFile(override)
		if err != nil {
			return nil, fmt.Errorf("read ALCOVE_RUNTIME_RELEASES_FILE: %w", err)
		}
		raw = b
	}
	releases, err := decodeJSON[map[string]release](raw)
	if err != nil {
		return nil, fmt.Errorf("read embedded releases: %w", err)
	}
	want := 0
	platforms := []string{"darwin-arm64", "darwin-amd64", "windows-amd64"}
	for id, p := range providers {
		if p.ManagedDownload != nil && !*p.ManagedDownload {
			// No managed download (claude-code): nothing to pin.
			continue
		}
		r, ok := releases[id]
		if id == "dsh" && !ok {
			continue
		}
		want++
		if !ok || !versionPattern.MatchString(r.Version) || len(r.Assets) != len(platforms) {
			return nil, fmt.Errorf("invalid version or platform list for %s", id)
		}
		for _, platform := range platforms {
			a := r.Assets[platform]
			if err := a.validate(); err != nil {
				return nil, fmt.Errorf("%s %s: %w", id, platform, err)
			}
		}
	}
	if len(releases) != want {
		return nil, errors.New("unexpected runtime provider in releases")
	}
	return releases, nil
}

func (a asset) validate() error {
	u, err := url.Parse(a.URL)
	if err != nil || !downloadURL(u, true) {
		return errors.New("invalid release URL")
	}
	checksum, err := hex.DecodeString(a.SHA256)
	if err != nil || len(checksum) != 32 {
		return errors.New("invalid SHA-256 pin")
	}
	if a.Format != "zip" && a.Format != "tar.gz" {
		return errors.New("release format must be zip or tar.gz")
	}
	if a.Tree {
		if a.Member != "" || !validTreePath(a.Entry) {
			return errors.New("tree asset requires a valid entry path and no member")
		}
		return nil
	}
	if _, ok := archivePath(a.Member); !ok || strings.HasSuffix(a.Member, "/") || a.Entry != "" {
		return errors.New("invalid archive member path")
	}
	return nil
}

func validTreePath(name string) bool {
	clean, ok := archivePath(name)
	if !ok || name != clean {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		// Windows can silently discard trailing dots and spaces in path components.
		if strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
			return false
		}
	}
	_, err := filepath.Localize(name)
	return err == nil
}

func downloadURL(u *url.URL, allowLoopback bool) bool {
	if u == nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.Opaque != "" {
		return false
	}
	if u.Scheme == "https" {
		return true
	}
	ip := net.ParseIP(u.Hostname())
	return allowLoopback && u.Scheme == "http" && ip != nil && ip.IsLoopback()
}

func archivePath(name string) (string, bool) {
	if name == "" || len(name) > 4096 || strings.HasPrefix(name, "/") ||
		strings.ContainsAny(name, "\\:\x00") {
		return "", false
	}
	for _, part := range strings.Split(name, "/") {
		if part == ".." {
			return "", false
		}
	}
	clean := path.Clean(name)
	return clean, clean != "."
}
