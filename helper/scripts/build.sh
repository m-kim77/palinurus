#!/bin/sh
set -eu

helper_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
if [ "$#" -gt 1 ]; then
    printf 'Usage: %s [output-path]\n' "$0" >&2
    exit 2
fi
output=${1:-"$helper_dir/bin/palinurus-helper"}
case "$output" in
    /*) ;;
    *) output="$PWD/$output" ;;
esac

cd "$helper_dir"
mkdir -p "$(dirname -- "$output")"
CGO_ENABLED=0 GOOS=darwin go build -trimpath -ldflags '-s -w' -o "$output" .
codesign -s - --force --options runtime "$output"
codesign --verify "$output"
