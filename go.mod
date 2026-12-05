module github.com/yiyiSmallti/precinct-runtimes

go 1.25.0

require (
	github.com/Masterminds/semver/v3 v3.5.0
	github.com/yiyiSmallti/precinct-dovetail v0.0.0-00010101000000-000000000000
	golang.org/x/sys v0.29.0
	gopkg.in/yaml.v3 v3.0.1
)

replace github.com/yiyiSmallti/precinct-dovetail => ../precinct-dovetail-runtimes
