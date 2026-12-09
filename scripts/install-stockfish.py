import hashlib
import platform
import shutil
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[1]
UPSTREAM = "https://github.com/official-stockfish/Stockfish"
DOWNLOAD = "https://stockfishchess.org/download/"
ARCHITECTURES = {"amd64": "x86-64", "x86_64": "x86-64", "aarch64": "arm64", "arm64": "arm64"}
ASSETS = {
    ("Linux", "x86-64"): ("stockfish-linux-x86-64-universal.tar.gz", "x86_64_digest"),
    ("Linux", "arm64"): ("stockfish-linux-arm64-universal.tar.gz", "arm64_digest"),
    ("Linux", "riscv64"): ("stockfish-linux-riscv64-universal.tar.gz", "riscv64_digest"),
    ("Darwin", "x86-64"): ("stockfish-macos-universal.tar.gz", "macos_digest"),
    ("Darwin", "arm64"): ("stockfish-macos-universal.tar.gz", "macos_digest"),
    ("Windows", "x86-64"): ("stockfish-windows-x86-64-universal.zip", "windows_x86_64_digest"),
    ("Windows", "arm64"): ("stockfish-windows-arm64-universal.zip", "windows_arm64_digest"),
}


def extract_binary(archive, executable, suffix):
    if archive.suffix == ".zip":
        member = f"stockfish/{archive.stem}{suffix}"
        with zipfile.ZipFile(archive) as package, package.open(member) as binary, executable.open("wb") as output:
            shutil.copyfileobj(binary, output)
    else:
        member = f"stockfish/{archive.name.removesuffix('.tar.gz')}"
        with tarfile.open(archive, "r:gz") as package:
            entry = package.getmember(member)
            if not entry.isfile():
                raise ValueError(f"{member} is not a regular file")
            with package.extractfile(entry) as binary, executable.open("wb") as output:
                shutil.copyfileobj(binary, output)
        executable.chmod(0o755)


def build_from_source(directory, system, commit):
    compiler = "clang++" if system == "Darwin" else "g++"
    if missing := [tool for tool in ("git", "make", compiler) if not shutil.which(tool)]:
        raise ValueError(f"Building the pinned source requires {', '.join(missing)}")
    source = directory / "source"
    subprocess.run(["git", "init", "--quiet", source], check=True)
    subprocess.run(["git", "-C", source, "fetch", "--quiet", "--depth=1", f"{UPSTREAM}.git", commit], check=True)
    subprocess.run(["git", "-C", source, "checkout", "--quiet", "--detach", "FETCH_HEAD"], check=True)
    family = "clang" if system == "Darwin" else "gcc"
    subprocess.run(["make", "-C", source / "src", "-j2", "profile-build", "ARCH=native", f"COMP={family}"], check=True)
    return source / "src" / "stockfish"


def install():
    system, machine = platform.system(), platform.machine().lower()
    asset = ASSETS.get((system, ARCHITECTURES.get(machine, machine)))
    if asset is None:
        raise ValueError(f"No pinned Stockfish binary for {system} {machine}")
    filename, digest_key = asset
    pin = dict(line.split("=", 1) for line in (ROOT / "scripts/stockfish-release.env").read_text().splitlines() if line)
    release = pin["release"]
    suffix = ".exe" if system == "Windows" else ""
    target = ROOT / ".engine" / f"stockfish{suffix}"
    target.parent.mkdir(exist_ok=True)

    with TemporaryDirectory(prefix="download-", dir=target.parent) as working:
        directory = Path(working)
        archive = directory / filename
        print(f"Downloading {filename} from {release}...", flush=True)
        try:
            with urlopen(f"{UPSTREAM}/releases/download/{release}/{filename}", timeout=60) as response:
                with archive.open("wb") as output:
                    shutil.copyfileobj(response, output)
        except HTTPError as error:
            if error.code != 404:
                raise
            if system == "Windows":
                raise ValueError(f"{release} is no longer downloadable. Pull the latest Flagfall pin and retry") from error
            print(f"Archive unavailable. Building {pin['source_commit']} from source...", flush=True)
            executable = build_from_source(directory, system, pin["source_commit"])
        else:
            with archive.open("rb") as file:
                actual_digest = hashlib.file_digest(file, "sha256").hexdigest()
            if actual_digest != pin[digest_key]:
                raise ValueError(f"SHA-256 mismatch for {filename}")
            executable = directory / target.name
            extract_binary(archive, executable, suffix)

        result = subprocess.run([executable], input=b"uci\nquit\n", stdout=subprocess.PIPE, timeout=15, check=True)
        if b"uciok" not in result.stdout.splitlines():
            raise ValueError("Stockfish did not answer the UCI handshake")
        try:
            executable.replace(target)
        except PermissionError as error:
            raise ValueError(f"Could not replace {target}. Stop any running Stockfish using it and retry") from error
    print(f"Installed {release} at {target}")


if __name__ == "__main__":
    try:
        install()
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, tarfile.TarError, zipfile.BadZipFile) as error:
        sys.exit(f"Stockfish install failed: {error}. Download a compatible engine from {DOWNLOAD} and pass --engine.")
