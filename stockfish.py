import hashlib
import os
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


ROOT = Path(__file__).resolve().parent
ENGINE_NAME = "stockfish.exe" if os.name == "nt" else "stockfish"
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


def stockfish_pin():
    lines = (ROOT / "scripts/stockfish-release.env").read_text().splitlines()
    return dict(line.split("=", 1) for line in lines if line)


def installed_engine():
    if not getattr(sys, "frozen", False):
        return ROOT / ".engine" / ENGINE_NAME
    home = Path.home()
    if os.name == "nt":
        directory = Path(os.environ.get("LOCALAPPDATA") or home / "AppData" / "Local") / "Flagfall"
    elif sys.platform == "darwin":
        directory = home / "Library" / "Application Support" / "Flagfall"
    else:
        directory = Path(os.environ.get("XDG_DATA_HOME") or home / ".local" / "share") / "flagfall"
    return directory / ENGINE_NAME


def restore_system_libraries():
    # PyInstaller's libraries are for the bundled interpreter, not Stockfish or the build tools.
    if not getattr(sys, "frozen", False):
        return
    if os.name == "nt":
        import ctypes

        ctypes.windll.kernel32.SetDllDirectoryW(None)
    elif sys.platform == "linux":
        original = os.environ.get("LD_LIBRARY_PATH_ORIG")
        if original is None:
            os.environ.pop("LD_LIBRARY_PATH", None)
        else:
            os.environ["LD_LIBRARY_PATH"] = original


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


def probe(executable):
    result = subprocess.run([executable], input=b"uci\nquit\n", stdout=subprocess.PIPE, timeout=15, check=True)
    lines = result.stdout.splitlines()
    if b"uciok" not in lines:
        raise ValueError("Stockfish did not answer the UCI handshake")
    return lines


def install(if_needed=False):
    system, machine = platform.system(), platform.machine().lower()
    asset = ASSETS.get((system, ARCHITECTURES.get(machine, machine)))
    if asset is None:
        raise ValueError(f"No pinned Stockfish binary for {system} {machine}")
    filename, digest_key = asset
    pin = stockfish_pin()
    release = pin["release"]
    suffix = ".exe" if system == "Windows" else ""
    target = installed_engine()
    if if_needed and target.is_file():
        try:
            current = probe(target)
        except (OSError, subprocess.SubprocessError, ValueError):
            pass
        else:
            if f"id name Stockfish {release.removeprefix('stockfish-')}".encode() in current:
                print(f"{release} is already installed at {target}")
                return
    target.parent.mkdir(parents=True, exist_ok=True)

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
                raise ValueError(f"{release} is no longer downloadable. Update Flagfall and retry") from error
            print(f"Archive unavailable. Building {pin['source_commit']} from source...", flush=True)
            executable = build_from_source(directory, system, pin["source_commit"])
        else:
            with archive.open("rb") as file:
                actual_digest = hashlib.file_digest(file, "sha256").hexdigest()
            if actual_digest != pin[digest_key]:
                raise ValueError(f"SHA-256 mismatch for {filename}")
            executable = directory / target.name
            extract_binary(archive, executable, suffix)

        probe(executable)
        try:
            executable.replace(target)
        except PermissionError as error:
            raise ValueError(f"Could not replace {target}. Stop any running Stockfish using it and retry") from error
    print(f"Installed {release} at {target}")


def install_main(if_needed=False):
    try:
        install(if_needed)
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, tarfile.TarError, zipfile.BadZipFile) as error:
        sys.exit(f"Stockfish install failed: {error}. Download a compatible engine from {DOWNLOAD} and pass --engine.")
