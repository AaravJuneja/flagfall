import asyncio
import json
import shlex
import subprocess
import sys
from contextlib import suppress

IDLE_SECONDS = 300
CLOSE_SECONDS = 10


class Predictor:
    """Run a JSON-lines move-prediction process only while the Analysis page is using it."""

    def __init__(self, command):
        self.command = shlex.split(command)
        self.request = self.process = self.task = None

    def ask(self, position, reply):
        self.request = position, reply
        if self.process is not None:
            self._send(position)
        elif self.task is None or self.task.done():
            self.task = asyncio.create_task(self._run())

    async def close(self):
        if self.task is not None:
            self.task.cancel()
            with suppress(asyncio.CancelledError):
                await self.task

    def _send(self, position):
        self.process.stdin.write(json.dumps(position).encode() + b"\n")

    async def _run(self):
        # A request that arrives while the process is closing starts a new one.
        while self.request is not None:
            process = None
            try:
                process = self.process = await asyncio.create_subprocess_exec(
                    *self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, limit=1024 * 1024, start_new_session=True
                )
                self._send(self.request[0])
                while line := await asyncio.wait_for(process.stdout.readline(), IDLE_SECONDS):
                    answer = json.loads(line)
                    if self.request is not None and answer.get("id") == self.request[0]["id"]:
                        (_, reply), self.request = self.request, None
                        await reply(answer)
            except TimeoutError:
                pass
            except (OSError, ValueError) as error:
                print(f"Move predictor failed: {error}", file=sys.stderr, flush=True)
            finally:
                unanswered, self.request, self.process = self.request, None, None
                if process is not None:
                    await self._stop(process)
            if unanswered is not None:
                position, reply = unanswered
                await reply({"id": position["id"], "error": "The move predictor stopped"})

    async def _stop(self, process):
        process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), CLOSE_SECONDS)
        except TimeoutError:
            with suppress(ProcessLookupError):
                process.kill()
            await process.wait()
