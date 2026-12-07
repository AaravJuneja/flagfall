import argparse
import asyncio
import io
import math
import os
import re
import sys
from contextlib import AsyncExitStack
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path

import aiohttp
import chess.engine
import chess.pgn

from viewer import Viewer, serve

LICHESS = "https://lichess.org"
WORLD_CHAMPIONSHIP = "qfkdt8mn"
DEFAULT_ENGINE = Path(__file__).resolve().parent / ".engine" / "stockfish"
PGN_OPTIONS = {"clocks": "true", "comments": "false"}
PGN_SEPARATOR = b"\n\n\n"


def diagnostic(message):
    print(message, file=sys.stderr, flush=True)


def parse_games(pgn):
    source = io.StringIO(pgn)
    while (game := chess.pgn.read_game(source)) is not None:
        if game.errors:
            diagnostic("Ignoring invalid PGN game")
            continue
        board = game.board()
        if board.uci_variant != "chess" or not board.is_valid():
            diagnostic("Ignoring invalid or unsupported PGN game")
            continue
        if game.headers["White"] != "?" and game.headers["Black"] != "?":
            yield game


def snapshot(game):
    board = game.board()
    moves = []
    clocks = {"white": None, "black": None}
    last_move = last_move_uci = None
    for node in game.mainline():
        color = chess.COLOR_NAMES[board.turn]
        if (clock := node.clock()) is not None:
            clocks[color] = clock
        last_move = board.variation_san([node.move])
        last_move_uci = node.move.uci()
        moves.append(board.san(node.move))
        board.push(node.move)

    headers = game.headers
    game_id = headers.get("GameURL") or "/".join(
        headers[key] for key in ("Event", "Round", "White", "Black")
    )
    return board, {
        "id": game_id,
        "event": headers.get("BroadcastName", headers["Event"]),
        "round": headers["Round"],
        "white": headers["White"],
        "black": headers["Black"],
        "result": headers["Result"],
        "fen": board.fen(),
        "last_move": last_move,
        "last_move_uci": last_move_uci,
        "moves": moves,
        "clocks": clocks,
        "lines": [],
        "received_at": datetime.now(UTC).isoformat(timespec="seconds"),
    }


def print_position(position):
    clocks = []
    for color, clock in position["clocks"].items():
        if clock is not None:
            minutes, seconds = divmod(int(clock), 60)
            hours, minutes = divmod(minutes, 60)
            clocks.append(f"{color.title()} {hours}:{minutes:02}:{seconds:02}")
    print(
        " | ".join([
            f"Game {position['round']}: {position['white']} vs {position['black']}",
            position["last_move"] or "Starting position",
            *clocks,
            *([position["result"]] if position["result"] != "*" else []),
        ]),
        flush=True,
    )


async def analyse(engine, board, game_id, args):
    if not board.legal_moves:
        return []
    searches = await asyncio.wait_for(
        engine.analyse(
            board, chess.engine.Limit(time=args.seconds), multipv=args.multipv, game=game_id
        ),
        timeout=args.seconds + 15,
    )
    lines = []
    for info in searches:
        if "score" not in info:
            continue
        score = info["score"].white()
        mate = score.mate()
        value = f"#{mate:+d}" if mate is not None else f"{score.score() / 100:+.2f}"
        lines.append({
            "eval": value,
            "depth": info.get("depth"),
            "pv": board.variation_san(info.get("pv", [])[:10]),
        })
    return lines


def print_lines(position, lines):
    if lines:
        print(f"  Game {position['round']} after {position['last_move'] or 'the start'}:", flush=True)
    for line in lines:
        depth = f" (depth {line['depth']})" if line["depth"] is not None else ""
        print(f"    {line['eval']}{depth}  {line['pv']}", flush=True)


async def pgn_frames(response):
    # Lichess appends two blank lines after each full PGN and sends spaces as keepalives.
    buffer = b""
    async for chunk in response.content.iter_any():
        buffer += chunk
        while PGN_SEPARATOR in buffer:
            frame, buffer = buffer.split(PGN_SEPARATOR, 1)
            if frame.strip():
                yield frame.strip().decode("utf-8")
        buffer = buffer.lstrip()
        if len(buffer) > 1024 * 1024:
            raise ValueError("Live PGN frame exceeded 1 MiB")


def retry_seconds(value):
    if not value:
        return 60
    try:
        return max(60, int(value))
    except ValueError:
        try:
            until = parsedate_to_datetime(value)
            return max(60, (until - datetime.now(UTC)).total_seconds())
        except (TypeError, ValueError):
            return 60


async def live_frames(client, path, viewer):
    delay = 2
    loop = asyncio.get_running_loop()
    while True:
        started = loop.time()
        wait = delay
        try:
            async with client.get(f"{LICHESS}{path}", params=PGN_OPTIONS) as response:
                response.raise_for_status()
                viewer.set_status("connected", "Connected to Lichess")
                diagnostic("Connected to Lichess. Waiting for broadcast updates.")
                async for frame in pgn_frames(response):
                    yield frame
                reason = "Lichess closed the stream"
        except aiohttp.ClientResponseError as error:
            if error.status == 429:
                wait = retry_seconds(error.headers.get("Retry-After"))
            elif error.status in (401, 403):
                raise ValueError("Lichess denied access. Check LICHESS_TOKEN and its study:read scope.") from None
            elif error.status < 500:
                raise
            reason = f"Lichess returned HTTP {error.status}"
        except (aiohttp.ClientConnectionError, aiohttp.ClientPayloadError, TimeoutError) as error:
            reason = str(error) or "Lichess stream timed out"

        if loop.time() - started >= 60:
            delay = 2
            wait = 2 if wait < 60 else wait
        message = f"{reason}. Reconnecting in {wait:g}s."
        viewer.set_status("reconnecting", message)
        diagnostic(message)
        await asyncio.sleep(wait)
        delay = min(delay * 2, 60)


async def watch(client, path, engine, args, viewer):
    latest = {}
    pending = {}
    ready = asyncio.Event()

    async def receive():
        async for frame in live_frames(client, path, viewer):
            for game in parse_games(frame):
                board, position = snapshot(game)
                game_id = position["id"]
                move_history = (board.root().fen(), tuple(position["moves"]))
                previous_history, previous = latest.get(game_id, (None, None))
                if previous_history == move_history:
                    if all(previous[key] == position[key] for key in ("result", "clocks")):
                        continue
                    position["lines"] = previous["lines"]
                else:
                    pending[game_id] = (board, move_history)
                    ready.set()
                latest[game_id] = (move_history, position)
                viewer.set_game(position)
                print_position(position)

    async def analyse_pending():
        while True:
            await ready.wait()
            game_id = next(iter(pending))
            board, move_history = pending.pop(game_id)
            if not pending:
                ready.clear()
            lines = await analyse(engine, board, game_id, args)
            current_history, position = latest[game_id]
            if current_history == move_history:
                position = {**position, "lines": lines}
                latest[game_id] = (move_history, position)
                viewer.set_game(position)
                print_lines(position, lines)

    tasks = [asyncio.create_task(receive()), asyncio.create_task(analyse_pending())]
    try:
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def resolve_round(client, event_id, selection):
    if selection and len(selection) == 8:
        return selection
    async with client.get(
        f"{LICHESS}/api/broadcast/{event_id}", timeout=aiohttp.ClientTimeout(total=20)
    ) as response:
        response.raise_for_status()
        event = await response.json()
    if selection is None and event.get("defaultRoundId"):
        return event["defaultRoundId"]
    for round_info in event["rounds"]:
        if round_info["name"] == f"Game {selection}":
            return round_info["id"]
    raise ValueError("No matching round. Pass its 8-character Lichess round ID.")


async def run(args):
    viewer = Viewer()
    try:
        transport, engine = await asyncio.wait_for(chess.engine.popen_uci(str(args.engine)), timeout=10)
    except FileNotFoundError:
        raise ValueError("Stockfish not found. Run `sh scripts/install-stockfish.sh` or pass --engine.") from None
    try:
        options = {"Threads": args.threads, "Hash": args.hash}
        if args.syzygy:
            if not args.syzygy.is_dir():
                raise ValueError("--syzygy must point to a directory of Syzygy tablebases")
            options["SyzygyPath"] = str(args.syzygy)
        await asyncio.wait_for(engine.configure(options), timeout=10)
        diagnostic(f"Flagfall | {engine.id.get('name', 'UCI engine')} | {args.threads} threads | {args.hash} MiB hash")

        async with AsyncExitStack() as stack:
            if args.serve:
                await stack.enter_async_context(serve(viewer, args.port))

            headers = {"User-Agent": "Flagfall/0.1 (+https://github.com/AaravJuneja/flagfall)"}
            if token := os.environ.get("LICHESS_TOKEN"):
                headers["Authorization"] = f"Bearer {token}"
            client = await stack.enter_async_context(aiohttp.ClientSession(
                headers=headers, timeout=aiohttp.ClientTimeout(total=None, connect=15, sock_read=85)
            ))
            if args.pgn:
                pgn = args.pgn.read_text(encoding="utf-8-sig")
                viewer.set_status("offline", "Local PGN snapshot")
            elif args.once:
                round_id = await resolve_round(client, args.event, args.round)
                async with client.get(
                    f"{LICHESS}/api/broadcast/round/{round_id}.pgn",
                    params=PGN_OPTIONS, timeout=aiohttp.ClientTimeout(total=20),
                ) as response:
                    response.raise_for_status()
                    pgn = await response.text()
                viewer.set_status("offline", "Lichess PGN snapshot")
            else:
                if args.round:
                    round_id = await resolve_round(client, args.event, args.round)
                    path = f"/api/stream/broadcast/round/{round_id}.pgn"
                else:
                    path = f"/api/stream/broadcast/tour/{args.event}.pgn"
                await watch(client, path, engine, args, viewer)
                return

            games = list(parse_games(pgn))
            if not games:
                message = "No games have been published for this snapshot yet."
                viewer.set_status("offline", message)
                diagnostic(message)
            for game in games:
                board, position = snapshot(game)
                viewer.set_game(position)
                print_position(position)
                lines = await analyse(engine, board, position["id"], args)
                viewer.set_game({**position, "lines": lines})
                print_lines(position, lines)
            if args.serve:
                await asyncio.Event().wait()
    finally:
        transport.close()


def positive_int(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


def positive_seconds(value):
    seconds = float(value)
    if not math.isfinite(seconds) or seconds <= 0:
        raise argparse.ArgumentTypeError("must be a positive number of seconds")
    return seconds


def main():
    parser = argparse.ArgumentParser(description="Follow a chess broadcast with local Stockfish analysis.")
    parser.add_argument("--event", default=WORLD_CHAMPIONSHIP, help="Lichess tournament ID (default: 2026 World Championship)")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--round", help="Lichess round ID or World Championship game number")
    source.add_argument("--pgn", type=Path, help="analyse the final position of each game in a local PGN")
    parser.add_argument("--once", action="store_true", help="fetch a single PGN snapshot instead of streaming")
    parser.add_argument("--serve", action="store_true", help="also show the feed in a local browser")
    parser.add_argument("--port", type=positive_int, default=8765, help="browser viewer port (default: 8765)")
    parser.add_argument("--engine", type=Path, default=DEFAULT_ENGINE, help="path to a native UCI engine")
    parser.add_argument("--threads", type=positive_int, default=min(6, os.cpu_count() or 1))
    parser.add_argument("--hash", type=positive_int, default=512, help="Stockfish hash size in MiB")
    parser.add_argument("--seconds", type=positive_seconds, default=4.0, help="search seconds per position")
    parser.add_argument("--multipv", type=positive_int, default=1, help="number of candidate lines")
    parser.add_argument("--syzygy", type=Path, help="optional local Syzygy tablebase directory")
    args = parser.parse_args()
    args.engine = args.engine.expanduser().resolve()
    if not re.fullmatch(r"[A-Za-z0-9]{8}", args.event):
        parser.error("--event must be an 8-character Lichess ID")
    if args.round and not re.fullmatch(r"[A-Za-z0-9]{8}|[1-9][0-9]{0,2}", args.round):
        parser.error("--round must be an 8-character Lichess ID or a game number")
    if args.port > 65535:
        parser.error("--port must be at most 65535")
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        return 0
    except (ValueError, OSError, aiohttp.ClientError, chess.engine.EngineError, TimeoutError) as error:
        diagnostic(str(error) or "Operation timed out")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
