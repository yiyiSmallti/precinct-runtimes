package main

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/Masterminds/semver/v3"
)

const supportedDSH = ">=0.2.1-rc.5 <0.2.2"

func dshVersionSatisfies(version, rng string) (bool, error) {
	v, err := semver.NewVersion(version)
	if err != nil {
		return false, fmt.Errorf("version %q: %w", version, err)
	}
	c, err := semver.NewConstraint(rng)
	if err != nil {
		return false, err
	}
	if v.Prerelease() == "" {
		return c.Check(v), nil
	}
	// npm admits a prerelease only when a comparator in the same "||" set
	// names a prerelease of the same major.minor.patch (">=0.2.1-rc.5 <0.3.0"
	// admits 0.2.1-rc.7 but not 0.2.2-rc.1; "1.0.0 - 2.0.0" admits none).
	// Masterminds is looser, so check only those sets, prereleases enabled.
	for _, set := range strings.Split(rng, "||") {
		eligible := false
		for _, m := range prereleaseRe.FindAllStringSubmatch(set, -1) {
			if pv, err := semver.NewVersion(m[1]); err == nil &&
				pv.Major() == v.Major() && pv.Minor() == v.Minor() && pv.Patch() == v.Patch() {
				eligible = true
			}
		}
		if !eligible {
			continue
		}
		sc, err := semver.NewConstraint(set)
		if err != nil {
			return false, err
		}
		sc.IncludePrerelease = true
		if sc.Check(v) {
			return true, nil
		}
	}
	return false, nil
}

// prereleaseRe finds versions carrying a prerelease tag ("0.2.1-rc.5"); the
// spaced " - " of a hyphen range does not match.
var prereleaseRe = regexp.MustCompile(`v?(\d+\.\d+\.\d+-[0-9A-Za-z.-]+)`)
