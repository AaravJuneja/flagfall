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
import psutil

from viewer import Viewer, serve

LICHESS = "https://lichess.org"
WORLD_CHAMPIONSHIP = "qfkdt8mn"
DEFAULT_ENGINE = Path(__file__).resolve().parent / ".engine" / "stockfish"
PGN_OPTIONS = {"clocks": "true", "comments": "false"}
PGN_SEPARATOR = b"\n\n\n"
MIB = 1024 * 1024
HASH_MEMORY_SHARE = 8  # Use one eighth of total memory for hash by default.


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
        "ratings": {color: headers.get(f"{color.title()}Elo") for color in ("white", "black")},
        "titles": {color: headers.get(f"{color.title()}Title") for color in ("white", "black")},
        "opening": headers.get("Opening"),
        "result": headers["Result"],
        "fen": board.fen(),
        "last_move": last_move,
        "last_move_uci": last_move_uci,
        "moves": moves,
        "clocks": clocks,
        "lines": [],
        "analysis_state": "paused",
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


def format_lines(board, searches):
    lines = []
    for info in searches:
        if "score" not in info:
            continue
        score = info["score"].white()
        mate = score.mate()
        value = f"#{mate:+d}" if mate is not None else f"{score.score() / 100:+.2f}"
        pv = info.get("pv", [])
        lines.append({
            "eval": value,
            "depth": info.get("depth"),
            "move": board.san(pv[0]) if pv else None,
            "pv": board.variation_san(pv[:10]),
        })
    return lines


async def analyse(engine, board, game_id, args, publish):
    count = min(args.multipv, board.legal_moves.count())
    if not count:
        publish([], "unavailable")
        return
    limit = chess.engine.Limit(time=args.seconds) if args.seconds is not None else None
    search = await asyncio.wait_for(engine.analysis(board, limit, multipv=count, game=game_id), timeout=15)
    last_report = float("-inf")
    loop = asyncio.get_running_loop()
    timeout = args.seconds + 15 if args.seconds is not None else None
    with search:
        async with asyncio.timeout(timeout):
            async for info in search:
                if limit is not None or info.get("multipv", 1) != count or "pv" not in info:
                    continue
                now = loop.time()
                if now - last_report >= 1:
                    publish(format_lines(board, search.multipv), "searching")
                    last_report = now
            publish(format_lines(board, search.multipv), "complete")


def print_lines(position, lines):
    if lines:
        print(f"  Game {position['round']} after {position['last_move'] or 'the start'}:", flush=True)
    for rank, line in enumerate(lines, start=1):
        rank_label = "Best" if rank == 1 else str(rank)
        depth = f" (depth {line['depth']})" if line["depth"] is not None else ""
        print(f"    {rank_label:>4}  {line['eval']}{depth}  {line['pv']}", flush=True)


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
    active_id = None
    active_search = None

    async def search_position(board, game_id, move_history):
        def publish(lines, state):
            history, current = latest[game_id]
            if active_id != game_id or history != move_history:
                return
            updated = {**current, "lines": lines, "analysis_state": state}
            latest[game_id] = (history, updated)
            viewer.set_game(updated)
            if lines != current["lines"]:
                print_lines(updated, lines)

        await analyse(engine, board, game_id, args, publish)

    async with asyncio.TaskGroup() as tasks:
        async for frame in live_frames(client, path, viewer):
            for game in parse_games(frame):
                board, position = snapshot(game)
                game_id = position["id"]
                move_history = (board.root().fen(), tuple(position["moves"]))
                previous_history, previous = latest.get(game_id, (None, None))
                if previous_history == move_history:
                    if all(previous[key] == position[key] for key in (
                        "result", "clocks", "opening", "ratings", "titles"
                    )):
                        continue
                    position["lines"] = previous["lines"]
                    position["analysis_state"] = previous["analysis_state"]
                else:
                    if active_search is not None and not active_search.done():
                        active_search.cancel()
                        if active_id != game_id:
                            old_history, old_position = latest[active_id]
                            paused = {**old_position, "analysis_state": "paused"}
                            latest[active_id] = (old_history, paused)
                            viewer.set_game(paused)
                    active_id = game_id
                    position["analysis_state"] = "searching"
                    active_search = tasks.create_task(search_position(board, game_id, move_history))
                latest[game_id] = (move_history, position)
                viewer.set_game(position)
                print_position(position)


async def analyse_snapshot(viewer, engine, games, args):
    positions = [snapshot(game) for game in games]
    for _, position in positions:
        viewer.set_game(position)
        print_position(position)
    if args.seconds is None:
        positions = positions[-1:]
    for board, position in positions:
        viewer.set_game({**position, "analysis_state": "searching"})

        def publish(lines, state, position=position):
            viewer.set_game({**position, "lines": lines, "analysis_state": state})
            print_lines(position, lines)

        await analyse(engine, board, position["id"], args, publish)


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


def resource_limits():
    try:
        cpus = len(psutil.Process().cpu_affinity())
    except (AttributeError, NotImplementedError, psutil.Error):
        cpus = os.cpu_count() or 1
    memory = psutil.virtual_memory().total

    # A cgroup can cap the process below the resources reported for the host.
    root = Path("/sys/fs/cgroup")
    try:
        memberships = Path("/proc/self/cgroup").read_text().splitlines()
    except OSError:
        return cpus, memory
    relative = next((line[3:].lstrip("/") for line in memberships if line.startswith("0::")), "")
    scope = root / relative
    for directory in (scope, *scope.parents):
        if not directory.is_relative_to(root):
            break
        try:
            quota, period = (directory / "cpu.max").read_text().split()
            if quota != "max":
                cpus = min(cpus, math.ceil(int(quota) / int(period)))
        except OSError:
            pass
        try:
            limit = (directory / "memory.max").read_text().strip()
            if limit != "max":
                memory = min(memory, int(limit))
        except OSError:
            pass
    return cpus, memory


async def run(args):
    viewer = Viewer()
    try:
        transport, engine = await asyncio.wait_for(chess.engine.popen_uci(str(args.engine)), timeout=10)
    except FileNotFoundError:
        raise ValueError("Stockfish not found. Run `sh scripts/install-stockfish.sh` or pass --engine.") from None
    try:
        cpus, memory = resource_limits()
        threads = args.threads or max(1, min(cpus, engine.options["Threads"].max))
        hash_mib = args.hash or max(1, min(memory // (HASH_MEMORY_SHARE * MIB), engine.options["Hash"].max))
        options = {"Threads": threads, "Hash": hash_mib}
        if args.syzygy:
            if not args.syzygy.is_dir():
                raise ValueError("--syzygy must point to a directory of Syzygy tablebases")
            options["SyzygyPath"] = str(args.syzygy)
        await asyncio.wait_for(engine.configure(options), timeout=10)
        diagnostic(f"Flagfall | {engine.id.get('name', 'UCI engine')} | {threads} threads | {hash_mib} MiB hash")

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
            await analyse_snapshot(viewer, engine, games, args)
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
    source.add_argument("--pgn", type=Path, help="analyse game positions from a local PGN")
    parser.add_argument("--once", action="store_true", help="fetch a single PGN snapshot instead of streaming")
    parser.add_argument("--serve", action="store_true", help="also show the feed in a local browser")
    parser.add_argument("--port", type=positive_int, default=8765, help="browser viewer port (default: 8765)")
    parser.add_argument("--engine", type=Path, default=DEFAULT_ENGINE, help="path to native Stockfish")
    parser.add_argument("--threads", type=positive_int, help="engine threads (default: available CPUs)")
    parser.add_argument("--hash", type=positive_int, help="hash in MiB (default: one eighth of available total RAM)")
    parser.add_argument("--seconds", type=positive_seconds, help="limit search time per position (default: continuous)")
    parser.add_argument("--multipv", type=positive_int, default=3, help="number of candidate lines (default: 3)")
    parser.add_argument("--syzygy", type=Path, help="optional local Syzygy tablebase directory")
    args = parser.parse_args()
    args.engine = args.engine.expanduser().resolve()
    if not re.fullmatch(r"[A-Za-z0-9]{8}", args.event):
        parser.error("--event must be an 8-character Lichess ID")
    if args.round and not re.fullmatch(r"[A-Za-z0-9]{8}|[1-9][0-9]{0,2}", args.round):
        parser.error("--round must be an 8-character Lichess ID or a game number")
    if args.port > 65535:
        parser.error("--port must be at most 65535")
    exit_code = 0
    try:
        try:
            asyncio.run(run(args))
        except* (ValueError, OSError, aiohttp.ClientError, chess.engine.EngineError, TimeoutError) as errors:
            for error in errors.exceptions:
                diagnostic(str(error) or "Operation timed out")
            exit_code = 1
    except KeyboardInterrupt:
        return 0
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
