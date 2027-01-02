import os
import shutil
import socket
import stat
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.error import URLError
from urllib.request import urlopen

import psutil

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from release_update import start_windows_update
from stockfish import stockfish_pin


def check(archive, work):
    name = "chess.exe" if os.name == "nt" else "chess"
    with zipfile.ZipFile(archive) as release:
        mode = release.getinfo(name).external_attr >> 16
        executable = Path(release.extract(name, work / "download"))
    if os.name != "nt":
        assert mode & stat.S_IXUSR, "Release archive lost executable permission"
        executable.chmod(mode & 0o777)

    home = work / "home"
    home.mkdir()
    path = str(Path(os.environ["SystemRoot"]) / "System32") if os.name == "nt" else "/usr/bin:/bin"
    env = dict(os.environ, HOME=str(home), USERPROFILE=str(home), XDG_DATA_HOME=str(home),
               LOCALAPPDATA=str(home), PATH=path)
    pgn = work / "local game.pgn"
    pgn.write_text('[White "White"]\n[Black "Black"]\n\n1. e4 {[%clk 0:14:59]} c5 *\n', encoding="utf-8")
    command = [executable, "--pgn", pgn.name, "--seconds", "0.2", "--threads", "1", "--hash", "16"]

    def run(*args, check=False, **kwargs):
        return subprocess.run(args, check=check, cwd=work, env=env, capture_output=True, text=True, **kwargs)

    assert "update" in run(executable, "--help", check=True, timeout=20).stdout
    result = run(executable, "install-engine", timeout=300)
    assert result.returncode == 0 and "Installed stockfish-" in result.stdout, result
    result = run(executable, "install-engine", "--if-needed", timeout=20)
    assert result.returncode == 0 and "already installed" in result.stdout, result
    result = run(*command, timeout=35)
    assert result.returncode == 0 and "Best " in result.stdout and "White 0:14:59" in result.stdout, result

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    replacement = None
    with subprocess.Popen([*command, "--serve", "--port", str(port)], cwd=work, env=env) as viewer:
        try:
            origin = f"http://127.0.0.1:{port}"
            deadline = time.monotonic() + 20
            while True:
                try:
                    with urlopen(origin, timeout=2) as response:
                        assert b"Flagfall" in response.read()
                    break
                except URLError:
                    if viewer.poll() is not None or time.monotonic() > deadline:
                        raise
                    time.sleep(0.1)
            for page in ("/analysis/", "/assets/analysis.js", "/assets/broadcast-data.js"):
                with urlopen(origin + page, timeout=5) as response:
                    assert len(response.read()) > 1000, page
            if os.name == "nt":
                staged = work / "replacement" / name
                staged.parent.mkdir()
                shutil.copy2(executable, staged)
                replacement = start_windows_update(staged, executable, stockfish_pin()["release"], env)
        finally:
            if viewer.poll() is None:
                if os.name == "nt":
                    children = psutil.Process(viewer.pid).children(recursive=True)
                    subprocess.run(["taskkill", "/PID", str(viewer.pid), "/T", "/F"], check=False, timeout=10)
                    _, alive = psutil.wait_procs(children, timeout=10)
                    assert not alive, alive
                else:
                    viewer.terminate()
            try:
                viewer.wait(timeout=10)
            except subprocess.TimeoutExpired:
                viewer.kill()
    if replacement is not None:
        with replacement:
            try:
                assert replacement.wait(timeout=30) == 0, "Windows self-update failed"
            except subprocess.TimeoutExpired:
                replacement.kill()
                raise


if __name__ == "__main__":
    with TemporaryDirectory(prefix="flagfall release ") as temporary:
        check(Path(sys.argv[1]).resolve(), Path(temporary))
    print("Packaged command installed Stockfish, analyzed a local PGN, and served both boards.")
