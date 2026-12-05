#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "Usage: $0 darwin-arm64|darwin-amd64|windows-amd64 [output-dir]" >&2
  exit 2
fi

platform=$1
case $platform in
  darwin-arm64) os=darwin; cpu=arm64; format=tar.gz ;;
  darwin-amd64) os=darwin; cpu=x64; format=tar.gz ;;
  windows-amd64) os=win32; cpu=x64; format=zip ;;
  *) echo "Unsupported dsh archive platform: $platform" >&2; exit 2 ;;
esac

script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
mkdir -p -- "${2:-dist}"
out=$(cd -- "${2:-dist}" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
tree=$tmp/dsh
mkdir -p -- "$tree"

dsh_version=0.2.1-rc.5
# Share the exact zod version required by dsh's packages.
cat > "$tree/package.json" <<JSON
{"name":"precinct-dsh-runtime","private":true,"dependencies":{"@deepseek-ai/dsh":"$dsh_version"},"overrides":{"zod":"4.4.3"}}
JSON

install_flags=(--no-audit --no-fund --omit=dev --include=optional --ignore-scripts --no-bin-links)
if [[ -n ${DSH_NPM_LOCK:-} ]]; then
  : "${DSH_NPM_CACHE:?set to the source npm _cacache directory}"
  node "$script_dir/offline-lock.cjs" "$DSH_NPM_LOCK" "$DSH_NPM_CACHE" "$tree"
  install_flags+=(--offline)
fi
(
  cd -- "$tree"
  npm install "${install_flags[@]}" --os="$os" --cpu="$cpu" --cache="$tmp/npm-cache" >&2
)
rm -f -- "$tree/package-lock.json" "$tree/node_modules/.package-lock.json"
node "$script_dir/prepare-tree.cjs" "$tree" "$os-$cpu"

name=dsh-$dsh_version-$platform.$format
export COPYFILE_DISABLE=1
if [[ $format == zip ]]; then
  # Git Bash's GNU tar cannot write ZIP files. Windows ships bsdtar.
  tar_command=tar
  if [[ ${OS:-} == Windows_NT ]]; then
    tar_command="$(cygpath -u "${SystemRoot:-${SYSTEMROOT:-C:/Windows}}")/System32/tar.exe"
  fi
  "$tar_command" --format zip -cf "$tmp/$name" -C "$tmp" dsh
else
  tar -czf "$tmp/$name" -C "$tmp" dsh
fi
mv -f -- "$tmp/$name" "$out/$name"
printf '%s\n' "$out/$name"
