import shutil
import sys
import zipfile
from pathlib import Path


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from release_update import RELEASE_BINARIES, TAG


def prepare(tag, directory):
    if not TAG.fullmatch(tag):
        raise ValueError(f"Invalid Stockfish release tag: {tag}")
    license_path = directory / "LICENSES.zip"
    with zipfile.ZipFile(license_path, "w", compression=zipfile.ZIP_DEFLATED) as licenses:
        for platform, filename in RELEASE_BINARIES.items():
            archive = directory / f"flagfall-{tag}-{platform}.zip"
            member = "chess.exe" if platform == "windows-x64" else "chess"
            with zipfile.ZipFile(archive) as bundle:
                executable = directory / filename
                with bundle.open(member) as binary, executable.open("wb") as output:
                    shutil.copyfileobj(binary, output)
                executable.chmod(bundle.getinfo(member).external_attr >> 16 & 0o777)
                licenses.writestr(f"{platform}/LICENSE", bundle.read("LICENSE"))
                for name in bundle.namelist():
                    if name.startswith("licenses/") and not name.endswith("/"):
                        licenses.writestr(f"{platform}/{name}", bundle.read(name))


if __name__ == "__main__":
    prepare(sys.argv[1], Path(sys.argv[2]))
