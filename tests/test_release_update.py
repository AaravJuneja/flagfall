import hashlib
import io
import os
import sys
import unittest
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from release_update import release_filename, stage_update, update


class UpdateTests(unittest.TestCase):
    def test_stages_only_a_checksum_verified_platform_binary(self):
        tag = "stockfish-dev-20261208-feb944e2"
        name = "chess.exe" if os.name == "nt" else "chess"
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(name, b"new executable")
        binary = data.getvalue()
        filename = release_filename(tag)

        with TemporaryDirectory() as working:
            directory = Path(working)
            installed = directory / f"my-{name}"
            installed.write_bytes(b"old executable")
            for matches in (False, True):
                stage = directory / str(matches)
                stage.mkdir()
                digest = hashlib.sha256(binary if matches else b"different contents").hexdigest()
                checksums = f"{digest}  {filename}\n".encode()
                with patch("release_update.fetch", side_effect=[io.BytesIO(checksums), io.BytesIO(binary)]):
                    if matches:
                        staged = stage_update(tag, installed, stage)
                        self.assertEqual(staged.name, installed.name)
                        self.assertEqual(staged.read_bytes(), b"new executable")
                    else:
                        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                            stage_update(tag, installed, stage)
                        self.assertFalse((stage / installed.name).exists())
                self.assertEqual(installed.read_bytes(), b"old executable")

    @unittest.skipIf(os.name == "nt", "Windows uses a helper process to replace the running executable")
    def test_update_replaces_the_binary_then_runs_its_engine_installer(self):
        tag = "stockfish-dev-20261208-feb944e2"

        def stage(_tag, executable, directory):
            staged = directory / executable.name
            staged.write_bytes(b"new executable")
            return staged

        with TemporaryDirectory() as working:
            executable = Path(working).resolve() / "chess"
            executable.write_bytes(b"old executable")
            metadata = io.BytesIO(f'{{"tag_name":"{tag}"}}'.encode())
            with (
                patch.object(sys, "frozen", True, create=True),
                patch.object(sys, "executable", str(executable)),
                patch("release_update.stockfish_pin", return_value={"release": "previous"}),
                patch("release_update.fetch", return_value=metadata),
                patch("release_update.stage_update", side_effect=stage),
                patch("release_update.os.execve") as launch,
            ):
                update()
            self.assertEqual(executable.read_bytes(), b"new executable")
            path, arguments, env = launch.call_args.args
            self.assertEqual((path, arguments), (executable, [str(executable), "install-engine", "--if-needed"]))
            self.assertEqual(env["PYINSTALLER_RESET_ENVIRONMENT"], "1")
