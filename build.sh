#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || -z $1 ]]; then
  echo "Usage: $0 <destination> [pi|codex|claude-code|dsh ...]" >&2
  exit 2
fi

root=$(cd -- "$(dirname -- "$0")" && pwd)
mkdir -p -- "$1"
dest=$(cd -- "$1" && pwd)
cd "$root"
shift

providers=(pi codex claude-code dsh)
if [[ $# -gt 0 ]]; then
  providers=("$@")
fi
for provider in "${providers[@]}"; do
  case "$provider" in
    pi|codex|claude-code|dsh) ;;
    *) echo "Unknown runtime provider: $provider" >&2; exit 2 ;;
  esac
  rm -rf -- "$dest/$provider" "$dest/precinct-$provider-"*.tgz
done

stage=$(mktemp -d "$dest/.precinct-runtimes-build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT

go run . validate-releases
node bundle/stage.mjs "$stage" "" "${providers[@]}"

build() {
  CGO_ENABLED=0 GOOS="$1" GOARCH="$2" go build -trimpath -buildvcs=false \
    -ldflags "-s -w -X main.providerID=$provider -X main.version=$version" -o "$3" .
}

if ! command -v lipo >/dev/null; then
  go build -o "$stage/machofat" ../precinct-dovetail-runtimes/tools/machofat/main.go
fi

for provider in "${providers[@]}"; do
  bin="$stage/$provider/bin"
  version=$(node -p 'require(process.argv[1]).version' "$stage/$provider/package.json")
  build windows amd64 "$bin/managed-runtime.exe"
  build darwin arm64 "$stage/arm64"
  build darwin amd64 "$stage/amd64"
  if command -v lipo >/dev/null; then
    lipo -create -output "$bin/managed-runtime-darwin" "$stage/arm64" "$stage/amd64"
  else
    "$stage/machofat" -o "$bin/managed-runtime-darwin" "$stage/arm64" "$stage/amd64"
  fi
  chmod +x "$bin/managed-runtime-darwin"
  (cd "$stage/$provider" && npm pack --silent --pack-destination "$dest" >/dev/null)
  mv -- "$stage/$provider" "$dest/"
done
