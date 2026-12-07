#!/bin/sh
set -eu

# Digests from https://github.com/official-stockfish/Stockfish/releases/tag/sf_19
case "$(uname -s)/$(uname -m)" in
    Linux/x86_64)
        binary=stockfish-linux-x86-64-universal
        digest=9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f
        ;;
    Linux/aarch64|Linux/arm64)
        binary=stockfish-linux-arm64-universal
        digest=fe26cfd1d9db4c8af3d21e24d9ff34cacb31c1f940085a7583da11796f2bac01
        ;;
    *)
        echo 'Download Stockfish 19 for your platform and pass its path with --engine.' >&2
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
    "https://github.com/official-stockfish/Stockfish/releases/download/sf_19/$binary.tar.gz" \
    -o "$archive"
printf '%s  %s\n' "$digest" "$archive" | sha256sum --check
tar -xzf "$archive" -C "$temporary" --strip-components=1 "stockfish/$binary"
chmod 755 "$temporary/$binary"
mv -f "$temporary/$binary" "$engine_dir/stockfish"
printf 'quit\n' | "$engine_dir/stockfish"
