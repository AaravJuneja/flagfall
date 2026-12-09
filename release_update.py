import base64
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp
from urllib.request import Request, urlopen

from stockfish import install_main, stockfish_pin


REPO = "AaravJuneja/flagfall"
TAG = re.compile(r"stockfish-dev-[0-9]{8}-[0-9a-f]{8}")
RELEASE_BINARIES = {
    "linux-x64": "chess-linux-x64",
    "macos-arm64": "chess-macos-arm64",
    "windows-x64": "chess.exe",
}
WINDOWS_REPLACE = """
$ErrorActionPreference = 'Stop'
$source = $env:FLAGFALL_UPDATE_SOURCE
$target = $env:FLAGFALL_UPDATE_TARGET
try {
    for ($attempt = 0; ; $attempt++) {
        try {
            [IO.File]::Replace($source, $target, [NullString]::Value)
            break
        } catch [IO.IOException], [UnauthorizedAccessException] {
            if ($attempt -ge 60) { throw }
            Start-Sleep -Milliseconds 200
        }
    }
    Write-Output "Installed Flagfall $env:FLAGFALL_UPDATE_TAG"
    & $target install-engine --if-needed
    exit $LASTEXITCODE
} finally {
    if ([IO.File]::Exists($source)) { [IO.File]::Delete($source) }
    [IO.Directory]::Delete([IO.Path]::GetDirectoryName($source))
}
"""


def release_platform():
    system = {"Darwin": "macos", "Linux": "linux", "Windows": "windows"}[platform.system()]
    machine = platform.machine().lower()
    arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64"}.get(machine, machine)
    return f"{system}-{arch}"


def release_filename(tag):
    return f"flagfall-{tag}-{release_platform()}.zip"


def fetch(url):
    return urlopen(Request(url, headers={"User-Agent": "Flagfall"}), timeout=60)


def stage_update(tag, executable, directory):
    assets = f"https://github.com/{REPO}/releases/download/{tag}"
    with fetch(f"{assets}/SHA256SUMS") as response:
        entries = (line.split() for line in response.read(65536).decode("ascii").splitlines())
        checksums = {entry[1]: entry[0] for entry in entries if len(entry) == 2}
    direct = RELEASE_BINARIES.get(release_platform())
    filename = direct if direct in checksums else release_filename(tag)
    digest = checksums.get(filename, "")
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError(f"No verified executable for this platform in {tag}")

    staged = directory / executable.name
    with TemporaryDirectory(dir=directory) as working:
        download = Path(working) / filename
        with fetch(f"{assets}/{filename}") as response, download.open("wb") as output:
            shutil.copyfileobj(response, output)
        with download.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != digest:
                raise ValueError(f"SHA-256 mismatch for {filename}")
        if filename == direct:
            download.replace(staged)
        else:
            member = "chess.exe" if os.name == "nt" else "chess"
            with zipfile.ZipFile(download) as bundle, bundle.open(member) as binary, staged.open("wb") as output:
                shutil.copyfileobj(binary, output)
    staged.chmod(executable.stat().st_mode & 0o777)
    return staged


def start_windows_update(staged, executable, tag, env):
    script = base64.b64encode(WINDOWS_REPLACE.encode("utf-16-le")).decode("ascii")
    powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    return subprocess.Popen([powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", script],
                            env=dict(env, FLAGFALL_UPDATE_SOURCE=str(staged), FLAGFALL_UPDATE_TARGET=str(executable),
                                     FLAGFALL_UPDATE_TAG=tag, PYINSTALLER_RESET_ENVIRONMENT="1"))


def update():
    if not getattr(sys, "frozen", False):
        raise ValueError("Run git pull to update a checkout, then run install-engine")
    with fetch(f"https://api.github.com/repos/{REPO}/releases/latest") as response:
        tag = json.load(response)["tag_name"]
    if not isinstance(tag, str) or not TAG.fullmatch(tag):
        raise ValueError("The latest Flagfall release does not have a Stockfish build tag")
    if tag == stockfish_pin()["release"]:
        print(f"Flagfall is already on {tag}", flush=True)
        return install_main(if_needed=True)

    executable = Path(sys.executable).resolve()
    env = dict(os.environ, PYINSTALLER_RESET_ENVIRONMENT="1")
    if os.name == "nt":
        directory = Path(mkdtemp(prefix=".chess-update-", dir=executable.parent))
        try:
            staged = stage_update(tag, executable, directory)
            print(f"Installing Flagfall {tag} after this process exits...", flush=True)
            start_windows_update(staged, executable, tag, os.environ)
        except BaseException:
            shutil.rmtree(directory)
            raise
        return

    with TemporaryDirectory(prefix=".chess-update-", dir=executable.parent) as working:
        stage_update(tag, executable, Path(working)).replace(executable)
    print(f"Installed Flagfall {tag}", flush=True)
    os.execve(executable, [str(executable), "install-engine", "--if-needed"], env)


def update_main():
    try:
        update()
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        sys.exit(f"Flagfall update failed: {error}")
