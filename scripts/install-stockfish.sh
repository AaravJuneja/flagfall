#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
. "$root/scripts/stockfish-release.env"
case "$(uname -s)/$(uname -m)" in
    Linux/x86_64)
        binary=stockfish-linux-x86-64-universal
        digest=$x86_64_digest
        ;;
    Linux/aarch64|Linux/arm64)
        binary=stockfish-linux-arm64-universal
        digest=$arm64_digest
        ;;
    *)
        echo "Download $release for your platform and pass its path with --engine." >&2
        exit 1
        ;;
esac

engine_dir="$root/.engine"
mkdir -p "$engine_dir"
temporary=$(mktemp -d "$engine_dir/download.XXXXXX")
archive="$temporary/$binary.tar.gz"
trap 'rm -rf -- "$temporary"' EXIT
trap 'exit 1' HUP INT TERM

upstream=https://github.com/official-stockfish/Stockfish
if status=$(curl --fail --location --silent --show-error --retry 2 \
    --write-out '%{http_code}' -o "$archive" \
    "$upstream/releases/download/$release/$binary.tar.gz"); then
    printf '%s  %s\n' "$digest" "$archive" | sha256sum --check
    tar -xzf "$archive" -C "$temporary" --strip-components=1 "stockfish/$binary"
    executable="$temporary/$binary"
elif [ "$status" = 404 ]; then
    echo "Archive unavailable. Building $release from source (requires git, make and g++)."
    source_dir="$temporary/source"
    git init --quiet "$source_dir"
    git -C "$source_dir" fetch --quiet --depth=1 "$upstream.git" "$source_commit"
    git -C "$source_dir" checkout --quiet --detach FETCH_HEAD
    make -C "$source_dir/src" -j2 profile-build ARCH=native
    executable="$source_dir/src/stockfish"
else
    exit 1
fi

chmod 755 "$executable"
printf 'quit\n' | "$executable"
mv -f "$executable" "$engine_dir/stockfish"
