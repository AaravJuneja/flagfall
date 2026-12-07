import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path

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


async def index(_request):
    return web.FileResponse(WEB_ROOT / "index.html")


@asynccontextmanager
async def serve(viewer, port):
    app = web.Application()
    app.router.add_get("/", index)
    app.router.add_get("/events", viewer.events)
    app.router.add_static("/assets/", WEB_ROOT)
    runner = web.AppRunner(app, handler_cancellation=True, shutdown_timeout=1)
    await runner.setup()
    try:
        await web.TCPSite(runner, "127.0.0.1", port).start()
        print(f"Viewer: http://127.0.0.1:{port}", flush=True)
        yield
    finally:
        await runner.cleanup()
