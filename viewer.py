import asyncio
import json
import sys
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import aiohttp
from aiohttp import web

WEB_ROOT = Path(__file__).resolve().parent / "web"


class Viewer:
    def __init__(self):
        self.status = {"state": "connecting", "message": "Waiting for the feed"}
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
        response = web.StreamResponse(headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
        })
        await response.prepare(request)
        sent_status = None
        sent_games = {}
        try:
            while True:
                changed = self.changed
                status = self.status
                games = list(self.games.items())
                if status is not sent_status:
                    await send_event(response, "status", status)
                    sent_status = status
                for game_id, game in games:
                    if game is not sent_games.get(game_id):
                        await send_event(response, "game", game)
                        sent_games[game_id] = game
                try:
                    await asyncio.wait_for(changed.wait(), timeout=15)
                except TimeoutError:
                    await response.write(b": keepalive\n\n")
        except ConnectionResetError:
            pass
        return response


async def send_event(response, event, payload):
    await response.write(f"event: {event}\ndata: {json.dumps(payload)}\n\n".encode())


async def publish_updates(viewer, url, token):
    delay = 2
    async with aiohttp.ClientSession(
        headers={"Authorization": f"Bearer {token}"}, timeout=aiohttp.ClientTimeout(total=10),
    ) as client:
        while True:
            changed = viewer.changed
            snapshot = {"status": viewer.status, "games": list(viewer.games.values())}
            try:
                async with client.post(url, json=snapshot, allow_redirects=False) as response:
                    if response.status != 204:
                        raise ValueError(f"HTTP {response.status}")
            except (aiohttp.ClientError, TimeoutError, ValueError) as error:
                print(f"Hosted viewer update failed: {error or 'request timed out'}", file=sys.stderr, flush=True)
                await asyncio.sleep(delay)
                delay = min(delay * 2, 60)
                continue
            delay = 2
            # Coalesce fast depth updates and send a heartbeat while the board is unchanged.
            await asyncio.sleep(2)
            with suppress(TimeoutError):
                await asyncio.wait_for(changed.wait(), timeout=23)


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


@asynccontextmanager
async def serve(viewer, port):
    app = web.Application()
    app.router.add_get("/", index)
    app.router.add_get("/analysis", analysis_page)
    app.router.add_get("/analysis/", analysis_page)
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
