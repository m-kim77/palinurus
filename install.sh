#!/bin/sh
# Palinurus helper installer (macOS, Chrome).
#   curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh
#   sh install.sh --dev-id <extension-id>   also allow a development extension ID
#   sh install.sh --uninstall               remove the helper and its registration
#
# PALINURUS_RELEASE_BASE overrides the download location (for testing).
set -eu

REPO=m-kim77/palinurus
RELEASE_BASE=${PALINURUS_RELEASE_BASE:-}
BINARY_NAME=palinurus-helper

say() { printf '%s\n' "$*"; }
die() { printf 'palinurus install: %s\n' "$*" >&2; exit 1; }

usage() {
    say "Usage: install.sh [--dev-id <extension-id>] [--uninstall]"
}

main() {
    uninstall=0
    dev_id=
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --uninstall) uninstall=1 ;;
            --dev-id)
                [ "$#" -ge 2 ] || die "--dev-id needs an extension ID"
                dev_id=$2
                shift
                ;;
            -h | --help) usage; exit 0 ;;
            *) usage >&2; exit 2 ;;
        esac
        shift
    done

    if [ "$(uname -s)" != "Darwin" ]; then
        say "Palinurus's terminal helper currently supports macOS only."
        say "Windows and Linux support is planned for a later release."
        exit 0
    fi

    [ -n "${HOME:-}" ] || die "HOME is not set"

    if [ -n "$dev_id" ]; then
        case "$dev_id" in
            *[!a-p]*) die "extension ID must be 32 lowercase letters from a to p" ;;
        esac
        [ "${#dev_id}" -eq 32 ] || die "extension ID must be 32 lowercase letters from a to p"
    fi

    data_dir="$HOME/Library/Application Support/Palinurus"
    bin_dir="$data_dir/bin"
    binary="$bin_dir/$BINARY_NAME"
    manifest="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.palinurus.helper.json"

    if [ "$uninstall" -eq 1 ]; then
        rm -f "$binary" "$manifest"
        rmdir "$bin_dir" 2>/dev/null || true
        say "Removed the Palinurus helper and its Chrome registration."
        say "Kept (delete by hand if you want them gone):"
        say "  $data_dir"
        say "  (workspaces.json, audit.jsonl, and your workspace folders are not touched)"
        exit 0
    fi

    case "$(uname -m)" in
        arm64 | aarch64) arch=arm64 ;;
        x86_64) arch=x64 ;;
        *) die "unsupported CPU: $(uname -m)" ;;
    esac
    asset="$BINARY_NAME-darwin-$arch"

    for tool in curl shasum codesign; do
        command -v "$tool" >/dev/null 2>&1 || die "$tool is required but was not found"
    done

    tmp=$(mktemp -d "${TMPDIR:-/tmp}/palinurus-install.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT INT TERM

    [ -n "$RELEASE_BASE" ] || RELEASE_BASE=$(latest_helper_base)
    say "Downloading $asset ..."
    curl -fsSL -o "$tmp/$asset" "$RELEASE_BASE/$asset" || die "could not download $RELEASE_BASE/$asset"
    curl -fsSL -o "$tmp/SHA256SUMS" "$RELEASE_BASE/SHA256SUMS" || die "could not download $RELEASE_BASE/SHA256SUMS"

    expected=$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1; exit }' "$tmp/SHA256SUMS")
    [ -n "$expected" ] || die "$asset is not listed in SHA256SUMS"
    actual=$(shasum -a 256 "$tmp/$asset" | awk '{ print $1 }')
    if [ "$expected" != "$actual" ]; then
        die "checksum mismatch for $asset (expected $expected, got $actual); nothing was installed"
    fi
    say "Checksum OK."

    chmod 755 "$tmp/$asset"
    # Apple Silicon kills unsigned or broken arm64 binaries, so re-sign ad hoc when needed.
    # The hardened runtime makes dyld ignore DYLD_* variables for the helper, which the
    # sandbox lets bind the bridge port; a signature without it is replaced too.
    if ! codesign --verify "$tmp/$asset" >/dev/null 2>&1 ||
        ! codesign -dv "$tmp/$asset" 2>&1 | grep -q 'flags=.*runtime'; then
        say "Signature missing, invalid or without the hardened runtime; signing ad hoc ..."
        codesign -s - --force --options runtime "$tmp/$asset" || die "codesign failed"
        codesign --verify "$tmp/$asset" || die "signature still invalid after signing"
    fi

    mkdir -p "$bin_dir"
    mv -f "$tmp/$asset" "$binary"

    if [ -n "$dev_id" ]; then
        "$binary" install-manifest --dev-id "$dev_id" >/dev/null || die "could not write the Chrome registration file"
    else
        "$binary" install-manifest >/dev/null || die "could not write the Chrome registration file"
    fi

    say "Installed Palinurus helper $("$binary" version)"
    say "  helper:       $binary"
    say "  registration: $manifest"
}

# The newest helper release. The repository's "latest" release may be something
# else (the extension), so the helper's own tags (helper-v*) are looked up.
latest_helper_base() {
    tag=$(curl -fsSL "https://api.github.com/repos/$REPO/releases?per_page=100" |
        sed -n 's/^ *"tag_name": *"\(helper-v[0-9A-Za-z._-]*\)".*/\1/p' | head -n 1) || tag=
    [ -n "$tag" ] || die "could not find a helper release at github.com/$REPO/releases"
    printf 'https://github.com/%s/releases/download/%s\n' "$REPO" "$tag"
}

# Keep this the last line: a truncated download then runs nothing.
main "$@"
