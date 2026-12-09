import subprocess
import sys
import sysconfig
import zipfile
from importlib.metadata import distributions
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"


sys.path.insert(0, str(ROOT))

from release_update import release_filename
from stockfish import stockfish_pin


def main():
    executable = "chess.exe" if sys.platform == "win32" else "chess"
    subprocess.run([
        sys.executable, "-m", "PyInstaller", "--noconfirm", "--onefile", "--noupx", "--name", "chess",
        "--specpath", "build", "--workpath", "build", "--distpath", str(DIST),
        "--add-data", f"{ROOT / 'web'}:web",
        "--add-data", f"{ROOT / 'scripts/stockfish-release.env'}:scripts",
        str(ROOT / "chess_live.py"),
    ], cwd=ROOT, check=True)

    archive = DIST / release_filename(stockfish_pin()["release"])
    license_paths = (Path(sysconfig.get_path("stdlib")) / "LICENSE.txt", Path(sys.base_prefix) / "LICENSE.txt")
    python_license = next(path for path in license_paths if path.is_file())
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
        bundle.write(DIST / executable, executable)
        bundle.write(ROOT / "LICENSE", "LICENSE")
        bundle.write(ROOT / "web/assets/third-party-licenses.txt", "licenses/web.txt")
        bundle.write(python_license, "licenses/Python.txt")
        for package in distributions():
            for file in package.files or ():
                if len(file.parts) < 2 or not file.parts[0].endswith(".dist-info"):
                    continue
                if file.parts[1] == "licenses" or file.name.lower().startswith(("license", "copying", "notice")):
                    bundle.write(file.locate(), f"licenses/{package.metadata['Name']}/{'/'.join(file.parts[1:])}")
    print(f"Built {archive}", flush=True)


if __name__ == "__main__":
    main()
