import asyncio
import sys
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import aiohttp
from aiohttp import web

WEB_ROOT = Path(__file__).resolve().parent / "web"


class Viewer:
    def __init__(self, engine_limits=None):
        self.status = {"state": "connecting", "message": "Waiting for the feed"}
        self.engine_limits = engine_limits
        self.games = {}
        self.changed = asyncio.Event()

    def set_status(self, state, message):
        self.status = {"state": state, "message": message}
        self._notify()

    def set_game(self, game):
        self.games[game["id"]] = game
        self._notify()

    def _notify(self):
        self.changed.set()
        self.changed = asyncio.Event()

    async def events(self, request):
        response = web.WebSocketResponse(heartbeat=25)
        await response.prepare(request)

        async def send_updates():
            sent_games = {}
            while True:
                changed = self.changed
                games = self.games.copy()
                await response.send_json({"status": self.status, "engine": self.engine_limits, "ids": list(games),
                                          "games": [game for key, game in games.items() if game is not sent_games.get(key)]})
                sent_games = games
                await changed.wait()

        sender = asyncio.create_task(send_updates())
        try:
            async for message in response:
                if message.type == aiohttp.WSMsgType.TEXT and message.data == "ping":
                    await response.send_str("pong")
        finally:
            sender.cancel()
            with suppress(asyncio.CancelledError, ConnectionError):
                await sender
        return response


async def publish_updates(viewer, url, token):
    delay = 2
    async with aiohttp.ClientSession(
        headers={"Authorization": f"Bearer {token}"},
        timeout=aiohttp.ClientTimeout(total=10, sock_connect=5, sock_read=8),
    ) as client:
        loop = asyncio.get_running_loop()
        while True:
            changed = viewer.changed
            snapshot = {"status": viewer.status, "engine": viewer.engine_limits, "games": list(viewer.games.values())}
            started = loop.time()
            try:
                async with client.post(url, json=snapshot, allow_redirects=False) as response:
                    elapsed = loop.time() - started
                    ray = response.headers.get("CF-Ray")
                    edge = f", Cloudflare ray {ray}" if ray else ""
                    if response.status != 204:
                        raise ValueError(f"HTTP {response.status}{edge}")
                    if elapsed >= 5:
                        timing = response.headers.get("Server-Timing")
                        detail = f", {timing}" if timing else ""
                        print(f"Hosted viewer update took {elapsed:.1f}s{edge}{detail}", file=sys.stderr, flush=True)
            except (aiohttp.ClientError, TimeoutError, ValueError) as error:
                if isinstance(error, aiohttp.ConnectionTimeoutError):
                    reason = "connection timed out"
                elif isinstance(error, aiohttp.SocketTimeoutError):
                    reason = "timed out waiting for a response"
                elif isinstance(error, TimeoutError):
                    reason = "request exceeded its total timeout"
                else:
                    reason = str(error) or type(error).__name__
                elapsed = loop.time() - started
                print(f"Hosted viewer update failed after {elapsed:.1f}s: {reason}; retrying in {delay}s",
                      file=sys.stderr, flush=True)
                await asyncio.sleep(delay)
                delay = min(delay * 2, 15)
                continue
            delay = 2
            # Coalesce fast depth updates and send a heartbeat while the board is unchanged.
            await asyncio.sleep(2)
            with suppress(TimeoutError):
                await asyncio.wait_for(changed.wait(), timeout=8)


@asynccontextmanager
async def publish(viewer, url, token):
    task = asyncio.create_task(publish_updates(viewer, url, token))
    try:
        yield
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


async def index(_request):
    return web.FileResponse(WEB_ROOT / "index.html")


async def analysis_page(_request):
    return web.FileResponse(WEB_ROOT / "analysis" / "index.html")


async def analysis_offline(_request):
    return web.FileResponse(WEB_ROOT / "offline-analysis.js")


@asynccontextmanager
async def serve(viewer, port):
    app = web.Application()
    app.router.add_get("/", index)
    app.router.add_get("/analysis", analysis_page)
    app.router.add_get("/analysis/", analysis_page)
    app.router.add_get("/offline-analysis.js", analysis_offline)
    app.router.add_get("/events", viewer.events)
    app.router.add_static("/assets/", WEB_ROOT / "assets")
    runner = web.AppRunner(app, handler_cancellation=True, shutdown_timeout=1)
    await runner.setup()
    try:
        await web.TCPSite(runner, "127.0.0.1", port).start()
        print(f"Viewer: http://127.0.0.1:{port}", flush=True)
        yield
    finally:
        await runner.cleanup()
