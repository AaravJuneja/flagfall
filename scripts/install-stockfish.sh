#!/bin/sh
set -eu

release=stockfish-dev-20261206-4b89b17c
# Digests from the pinned GitHub release assets.
case "$(uname -s)/$(uname -m)" in
    Linux/x86_64)
        binary=stockfish-linux-x86-64-universal
        digest=756151d4f7c9fa6e260ab5fbaba9dea13f0b26b054124f2d79fe31dd222ce77b
        ;;
    Linux/aarch64|Linux/arm64)
        binary=stockfish-linux-arm64-universal
        digest=fafc72ed0258aab6ffc10a8904aca2c4f32336d1312acae52644d51fdb16bc78
        ;;
    *)
        echo "Download $release for your platform and pass its path with --engine." >&2
        exit 1
        ;;
esac

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
engine_dir="$root/.engine"
mkdir -p "$engine_dir"
temporary=$(mktemp -d "$engine_dir/download.XXXXXX")
archive="$temporary/$binary.tar.gz"
trap 'rm -f "$archive" "$temporary/$binary"; rmdir "$temporary"' EXIT
trap 'exit 1' HUP INT TERM

curl --fail --location --silent --show-error --retry 2 \
    "https://github.com/official-stockfish/Stockfish/releases/download/$release/$binary.tar.gz" \
    -o "$archive"
printf '%s  %s\n' "$digest" "$archive" | sha256sum --check
tar -xzf "$archive" -C "$temporary" --strip-components=1 "stockfish/$binary"
chmod 755 "$temporary/$binary"
printf 'quit\n' | "$temporary/$binary"
mv -f "$temporary/$binary" "$engine_dir/stockfish"
