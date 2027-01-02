import argparse
import asyncio
import io
import math
import os
import re
import secrets
import sqlite3
import sys
import time
from contextlib import AsyncExitStack, suppress
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import aiohttp
import chess.engine
import chess.pgn
import psutil

from analysis_cache import AnalysisCache
from predictor import Predictor
from release_update import update_main
from stockfish import (
    ENGINE_NAME,
    install_main,
    installed_engine,
    restore_system_libraries,
)
from viewer import Viewer, publish, serve

LICHESS = "https://lichess.org"
MASTERS_URL = "https://explorer.lichess.org/masters"
USER_AGENT = "Flagfall/0.1 (+https://github.com/AaravJuneja/flagfall)"
WORLD_CHAMPIONSHIP = "qfkdt8mn"
RECENT_EVENT_MS = 14 * 86_400_000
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
    move_clocks = []
    last_move = last_move_uci = None
    for node in game.mainline():
        color = chess.COLOR_NAMES[board.turn]
        if (clock := node.clock()) is not None:
            clocks[color] = clock
        move_clocks.append(clock)
        number, white = board.fullmove_number, board.turn == chess.WHITE
        moves.append(board.san_and_push(node.move))
        last_move_uci = node.move.uci()
    if moves:
        last_move = f"{number}. {moves[-1]}" if white else f"{number}...{moves[-1]}"

    headers = game.headers
    game_id = headers.get("GameURL") or "/".join(
        headers[key] for key in ("Event", "Round", "White", "Black")
    )
    root = board.root().fen()
    return board, {
        **({"starting_fen": root} if root != chess.STARTING_FEN else {}),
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
        "move_clocks": move_clocks,
        "terminal": board.is_game_over(),
        "lines": [],
        "evals": [],
        "masters": None,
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
            "uci": pv[0].uci() if pv else None,
            "pv": board.variation_san(pv if not lines else pv[:10]),
        })
    return lines


async def analyse(engine, board, game_id, args, publish, cache=None):
    count = min(args.multipv, board.legal_moves.count())
    if not count:
        publish([], "unavailable")
        return
    limit = chess.engine.Limit(time=args.seconds) if args.seconds is not None else None
    timeout = args.seconds + 15 if args.seconds is not None else None
    key = cache.key(board, count) if cache is not None else None
    depth, completed = cache.load(key) if cache is not None else (0, [])
    saved_depth = depth
    if completed:
        publish(completed, "restoring")
    search = await asyncio.wait_for(engine.analysis(board, limit, multipv=count, game=game_id), timeout=15)
    iteration = []
    with search:
        async with asyncio.timeout(timeout):
            async for info in search:
                level = info.get("depth", 0)
                if (level <= depth or "pv" not in info or "score" not in info
                        or info.get("lowerbound") or info.get("upperbound")):
                    continue
                rank = info.get("multipv", 1)
                if rank == 1:
                    iteration = [info]
                elif iteration and len(iteration) == rank - 1 and iteration[0]["depth"] == level:
                    iteration.append(info)
                if len(iteration) == count and iteration[-1]["depth"] == level:
                    depth = level
                    completed = format_lines(board, iteration)
                    if cache is not None:
                        cache.save(key, depth, completed)
                    if limit is None:
                        publish(completed, "searching")
            if completed and depth == saved_depth:
                publish(completed, "paused")
            else:
                publish(completed or format_lines(board, search.multipv), "complete")


def summary(lines):
    return [lines[0]["eval"], lines[0]["move"], lines[0]["depth"]] if lines else None


def history_evals(board, sans, known, cache=None, multipv=None, previous=()):
    # Best line for each earlier position, from this run or from saved checkpoints.
    evals = []
    replay = board.root()
    root = replay.fen()
    for index, move in enumerate(board.move_stack):
        entry = previous[index] if index < len(previous) else None
        entry = entry or known.get((root, tuple(sans[:index])))
        if entry is None and cache is not None:
            count = min(multipv, replay.legal_moves.count())
            entry = summary(cache.load(cache.key(replay, count))[1])
        evals.append(entry)
        replay.push(move)
    return evals


def print_lines(position, lines):
    if lines:
        source = " (saved analysis)" if position.get("analysis_state") == "restoring" else ""
        print(f"  Game {position['round']} after {position['last_move'] or 'the start'}{source}:", flush=True)
    masters = position.get("masters")
    for rank, line in enumerate(lines, start=1):
        rank_label = "Best" if rank == 1 else str(rank)
        depth = f" (depth {line['depth']})" if line["depth"] is not None else ""
        share = ""
        if masters and line.get("uci") in masters["moves"]:
            share = f" | Masters {play_rate(masters['moves'][line['uci']]['games'], masters['games'])}"
        print(f"    {rank_label:>4}  {line['eval']}{depth}  {line['pv']}{share}", flush=True)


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


def game_count(stats):
    return stats["white"] + stats["draws"] + stats["black"]


def play_rate(count, total):
    share = count / total
    return "<0.1%" if 0 < share < 0.001 else f"{share:.1%}"


class MastersExplorer:
    def __init__(self, client):
        self.client = client
        self.cache = {}
        self.misses = {}
        self.lock = asyncio.Lock()
        self.retry_at = 0

    async def lookup(self, board, game_id):
        # The first four FEN fields identify a position, including castling and en passant.
        fen = " ".join(board.fen().split()[:4])
        async with self.lock:
            if game_id in self.misses:
                root, moves = self.misses[game_id]
                if board.move_stack[:len(moves)] == moves and board.root().fen() == root:
                    return self.cache.get(fen)
                del self.misses[game_id]

            if fen not in self.cache:
                result = await self.fetch(board, fen)
                if result is None:
                    return None
                self.cache[fen] = result
            result = self.cache[fen]
            if not result["games"]:
                self.misses[game_id] = (board.root().fen(), board.move_stack.copy())
            return result

    async def fetch(self, board, fen):
        loop = asyncio.get_running_loop()
        if loop.time() < self.retry_at:
            return None
        moves = board.legal_moves.count()
        if not moves:
            return None
        try:
            params = {"fen": fen, "moves": moves, "topGames": 0}
            async with self.client.get(MASTERS_URL, params=params) as response:
                if response.status == 429:
                    self.retry_at = loop.time() + retry_seconds(response.headers.get("Retry-After"))
                response.raise_for_status()
                data = await response.json()
            total = game_count(data)
            continuations = {}
            for entry in sorted(data["moves"], key=game_count, reverse=True):
                # Explorer uses king-to-rook notation for castling, unlike standard Stockfish UCI.
                move = board.parse_uci(entry["uci"])
                continuations[move.uci()] = {"move": board.san(move), "games": game_count(entry)}
        except (aiohttp.ClientError, TimeoutError, KeyError, TypeError, ValueError) as error:
            diagnostic(f"Masters explorer unavailable: {error or 'request timed out'}")
            return None
        return {"games": total, "moves": continuations}


async def publish_masters(explorer, viewer, board, game_id):
    masters = await explorer.lookup(board, game_id)
    current = viewer.games[game_id]
    if not masters or not masters["games"] or current["fen"] != board.fen():
        return
    viewer.set_game({**current, "masters": masters})
    total = masters["games"]
    popular = list(masters["moves"].values())[:3]
    moves = ", ".join(f"{move['move']} {play_rate(move['games'], total)}" for move in popular)
    label = f"  Game {current['round']} Masters ({total:,} games)"
    print(f"{label}: {moves}" if moves else label, flush=True)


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


async def watch(client, path, engine, args, viewer, explorer=None, cache=None):
    histories = {}
    lookups = {}
    known = {}
    active_id = None
    active_search = None

    async def search_position(board, game_id, move_history):
        def publish(lines, state):
            if lines:
                known[move_history] = summary(lines)
            if active_id != game_id or histories[game_id] != move_history:
                return
            current = viewer.games[game_id]
            updated = {**current, "lines": lines, "analysis_state": state}
            viewer.set_game(updated)
            if lines != current["lines"]:
                print_lines(updated, lines)

        await analyse(engine, board, game_id, args, publish, cache)

    async with asyncio.TaskGroup() as tasks:
        async for frame in live_frames(client, path, viewer):
            for game in parse_games(frame):
                board, position = snapshot(game)
                game_id = position["id"]
                move_history = (board.root().fen(), tuple(position["moves"]))
                if histories.get(game_id) == move_history:
                    previous = viewer.games[game_id]
                    if all(previous[key] == position[key] for key in (
                        "result", "clocks", "opening", "ratings", "titles"
                    )):
                        continue
                    position["lines"] = previous["lines"]
                    position["evals"] = previous["evals"]
                    position["masters"] = previous["masters"]
                    position["analysis_state"] = previous["analysis_state"]
                else:
                    old = histories.get(game_id)
                    extends = old and old[0] == move_history[0] and move_history[1][:len(old[1])] == old[1]
                    position["evals"] = history_evals(
                        board, position["moves"], known, cache, args.multipv if cache else None,
                        viewer.games[game_id]["evals"] if extends else (),
                    )
                    if active_search is not None and not active_search.done():
                        active_search.cancel()
                        if active_id != game_id:
                            viewer.set_game({**viewer.games[active_id], "analysis_state": "paused"})
                    active_id = game_id
                    position["analysis_state"] = "searching"
                    active_search = tasks.create_task(search_position(board, game_id, move_history))
                    if explorer is not None:
                        if game_id in lookups:
                            lookups[game_id].cancel()
                        lookups[game_id] = tasks.create_task(publish_masters(explorer, viewer, board, game_id))
                histories[game_id] = move_history
                viewer.set_game(position)
                print_position(position)


async def analyse_snapshot(viewer, engine, games, args, explorer, cache):
    positions = [snapshot(game) for game in games]
    for board, position in positions:
        position["evals"] = history_evals(board, position["moves"], {}, cache, args.multipv)
        viewer.set_game(position)
        print_position(position)
    async with asyncio.TaskGroup() as tasks:
        if explorer is not None:
            for board, position in positions:
                tasks.create_task(publish_masters(explorer, viewer, board, position["id"]))
        if args.seconds is None:
            positions = positions[-1:]
        for board, position in positions:
            game_id = position["id"]
            viewer.set_game({**viewer.games[game_id], "analysis_state": "searching"})

            def publish(lines, state, game_id=game_id):
                current = viewer.games[game_id]
                updated = {**current, "lines": lines, "analysis_state": state}
                viewer.set_game(updated)
                if lines != current["lines"]:
                    print_lines(updated, lines)

            await analyse(engine, board, game_id, args, publish, cache)


def analysis_board(fen, moves):
    board = chess.Board(fen)
    if not board.is_valid():
        raise ValueError("Invalid starting position")
    for move in moves:
        board.push_uci(move)
    return board


async def analysis_session(engine, args, cache, engine_limits):
    origin = args.publish_url.removesuffix("/publish")
    session = secrets.token_urlsafe(24)
    address = urlsplit(f"{origin}/analysis/engine")
    url = urlunsplit(address._replace(scheme="wss" if address.scheme == "https" else "ws"))
    print(f"Open this private link to analyse positions:\n{origin}/analysis/#session={session}", flush=True)
    headers = {"Authorization": f"Bearer {os.environ['FLAGFALL_PUBLISH_TOKEN']}", "X-Flagfall-Session": session,
               "X-Flagfall-Threads": str(engine_limits["threads"]), "X-Flagfall-Hash": str(engine_limits["hash_mib"])}
    predictor = None
    if args.predictor:
        predictor = Predictor(args.predictor)
        headers["X-Flagfall-Predictor"] = args.predictor_name

    async def search_position(command, socket):
        changed = asyncio.Event()
        result = None

        def report(lines, state, message=None):
            nonlocal result
            result = {"id": command["id"], "lines": lines[:3], "state": state, "message": message}
            changed.set()

        async def send_results():
            while True:
                await changed.wait()
                changed.clear()
                outgoing = result
                try:
                    await socket.send_json(outgoing)
                except ConnectionError:
                    await socket.close()
                    return
                if outgoing["state"] not in ("searching", "restoring"):
                    return
                # Report the first depth immediately, then coalesce further iterations for this position.
                await asyncio.sleep(1.5)

        sender = asyncio.create_task(send_results())
        try:
            try:
                board = analysis_board(command["fen"], command["moves"])
            except ValueError:
                report([], "invalid", "Stockfish could not analyse this starting position or move sequence.")
            else:
                outcome = board.outcome()
                if outcome is None:
                    await analyse(engine, board, session, args, report, cache)
                else:
                    message = (f"Draw by {outcome.termination.name.lower().replace('_', ' ')}." if outcome.winner is None
                               else f"Checkmate. {chess.COLOR_NAMES[outcome.winner].title()} wins.")
                    report([], "terminal", message)
            await sender
        finally:
            sender.cancel()
            with suppress(asyncio.CancelledError):
                await sender

    def predict(command, socket):
        async def reply(answer):
            with suppress(ConnectionError):
                await socket.send_json({"id": answer.pop("id"), "lines": [], "guess": answer})

        predictor.ask({name: command[name] for name in ("id", "fen", "moves")}, reply)

    async with AsyncExitStack() as stack:
        if predictor is not None:
            stack.push_async_callback(predictor.close)
        client = await stack.enter_async_context(
            aiohttp.ClientSession(headers=headers, timeout=aiohttp.ClientTimeout(total=15))
        )
        delay = 2
        while True:
            wait = delay
            try:
                async with client.ws_connect(url, heartbeat=25) as socket, asyncio.TaskGroup() as tasks:
                    delay = wait = 2
                    search = None
                    try:
                        async for message in socket:
                            if message.type != aiohttp.WSMsgType.TEXT:
                                continue
                            command = message.json()
                            if search is not None:
                                search.cancel()
                                with suppress(asyncio.CancelledError):
                                    await search
                            search = tasks.create_task(search_position(command, socket)) if command["id"] else None
                            if predictor is not None and command.get("guess"):
                                predict(command, socket)
                    finally:
                        if search is not None:
                            search.cancel()
            except aiohttp.WSServerHandshakeError as error:
                if error.status == 429:
                    wait = retry_seconds(error.headers.get("Retry-After"))
                elif 400 <= error.status < 500:
                    raise ValueError(f"Analysis relay returned HTTP {error.status}") from error
            except (aiohttp.ClientError, TimeoutError):
                pass
            await asyncio.sleep(wait)
            delay = min(delay * 2, 30)


async def biggest_event(client):
    """Choose the event to follow by the same rule as biggestEvent in browser/broadcast-data.js."""
    now = time.time() * 1000
    events = []
    for page in range(1, 5):
        async with client.get(
            f"{LICHESS}/api/broadcast/top", params={"page": page}, timeout=aiohttp.ClientTimeout(total=20)
        ) as response:
            response.raise_for_status()
            listing = await response.json()
        finished = listing["past"]["currentPageResults"]
        for entry, active in [*((entry, True) for entry in listing.get("active", []) if page == 1),
                              *((entry, False) for entry in finished)]:
            tour, current = entry["tour"], entry.get("round") or {}
            dates = tour.get("dates") or [current.get("startsAt") or tour.get("createdAt", 0)]
            running = active and bool(current.get("ongoing") or dates[0] <= now)
            recent = running or now - dates[-1] < RECENT_EVENT_MS
            title = recent and bool(re.search(r"\bworld\b.*\bchampionship", tour["name"], re.IGNORECASE))
            rank = (recent, tour.get("tier", 0) if recent else 0, running, title, 0 if running else dates[-1])
            events.append((rank, tour))
        (_, tier, running, *_), best = max(events, key=lambda event: event[0])
        if (running and tier >= 5) or not listing["past"].get("nextPage"):
            break
    return best


async def resolve_round(client, event_id, selection):
    if selection and len(selection) == 8:
        return selection
    async with client.get(
        f"{LICHESS}/api/broadcast/{event_id}", timeout=aiohttp.ClientTimeout(total=20)
    ) as response:
        response.raise_for_status()
        event = await response.json()
    # Lichess points a finished event's default back to its first round.
    if selection is None and event["rounds"] and all(entry.get("finished") for entry in event["rounds"]):
        return event["rounds"][-1]["id"]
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


def find_engine(explicit_path):
    if explicit_path is not None:
        return explicit_path.expanduser().resolve()
    pinned = installed_engine()
    if pinned.is_file():
        return pinned.resolve()
    # Windows can implicitly search the working directory when starting executables.
    # Only use absolute PATH entries for automatic discovery on every platform.
    for entry in os.get_exec_path():
        directory = Path(entry.strip('"') if os.name == "nt" else entry)
        candidate = directory / ENGINE_NAME
        if directory.is_absolute() and candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate.resolve()
    install_command = "chess install-engine" if getattr(sys, "frozen", False) else "uv run --locked python scripts/install-stockfish.py"
    raise ValueError(f"Stockfish not found. Run `{install_command}`, add Stockfish to PATH, "
                     "or pass its executable with --engine.")


async def run(args):
    engine_path = find_engine(args.engine)
    try:
        transport, engine = await asyncio.wait_for(chess.engine.popen_uci(str(engine_path), setpgrp=True), timeout=10)
    except (OSError, chess.engine.EngineError, TimeoutError) as error:
        detail = str(error) or "UCI handshake timed out"
        raise ValueError(f"Could not start Stockfish at {engine_path}: {detail}. "
                         "Check that the executable matches your OS and CPU, or pass another build with --engine.") from error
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
        engine_limits = {"threads": threads, "hash_mib": hash_mib}

        async with AsyncExitStack() as stack:
            cache = None
            if args.seconds is None:
                try:
                    home = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state")
                    binary = engine_path.stat()
                    profile = [engine.id, str(engine_path), binary.st_size, binary.st_mtime_ns, options.get("SyzygyPath")]
                    cache = AnalysisCache(home / "flagfall" / "analysis.sqlite3", profile)
                    stack.callback(cache.close)
                except (OSError, sqlite3.Error) as error:
                    diagnostic(f"Analysis cache unavailable: {error}")
            if args.analysis:
                await analysis_session(engine, args, cache, engine_limits)
                return
            viewer = Viewer(engine_limits)
            if args.serve:
                await stack.enter_async_context(serve(viewer, args.port))
            if args.publish_url:
                await stack.enter_async_context(publish(viewer, args.publish_url, os.environ["FLAGFALL_PUBLISH_TOKEN"]))

            explorer = None
            if not args.pgn and not args.no_explorer:
                explorer_client = await stack.enter_async_context(aiohttp.ClientSession(
                    headers={"User-Agent": USER_AGENT}, timeout=aiohttp.ClientTimeout(total=8),
                ))
                explorer = MastersExplorer(explorer_client)

            headers = {"User-Agent": USER_AGENT}
            if token := os.environ.get("LICHESS_TOKEN"):
                headers["Authorization"] = f"Bearer {token}"
            client = await stack.enter_async_context(aiohttp.ClientSession(
                headers=headers, timeout=aiohttp.ClientTimeout(total=None, connect=15, sock_read=85)
            ))
            if not args.event and not args.pgn and not (args.round and len(args.round) == 8):
                if args.round:
                    args.event = WORLD_CHAMPIONSHIP
                while not args.event:
                    try:
                        event = await biggest_event(client)
                    except (aiohttp.ClientError, TimeoutError):
                        if args.once:
                            raise
                        diagnostic("Couldn't load the Lichess event list. Retrying in 60 seconds.")
                        await asyncio.sleep(60)
                    else:
                        args.event = event["id"]
                        diagnostic(f"Following {event['name']}")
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
                await watch(client, path, engine, args, viewer, explorer, cache)
                return

            games = list(parse_games(pgn))
            if not games:
                message = "No games have been published for this snapshot yet."
                viewer.set_status("offline", message)
                diagnostic(message)
            await analyse_snapshot(viewer, engine, games, args, explorer, cache)
            if args.serve or args.publish_url:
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
    arguments = sys.argv[1:]
    command = arguments[0] if arguments else None
    if command in ("install-engine", "update"):
        parser = argparse.ArgumentParser(prog=f"{Path(sys.argv[0]).name} {command}")
        if command == "update":
            parser.description = "Update an installed Flagfall executable and its Stockfish engine."
            parser.parse_args(arguments[1:])
            return update_main()
        parser.description = "Install the pinned Stockfish build for this machine."
        parser.add_argument("--if-needed", action="store_true", help="skip if the pinned build is already installed")
        return install_main(parser.parse_args(arguments[1:]).if_needed)

    parser = argparse.ArgumentParser(description="Follow a chess broadcast or analyse your own moves with Stockfish.",
                                     epilog="Commands: install-engine downloads pinned Stockfish; update upgrades a released binary.")
    parser.add_argument("--event", help="Lichess tournament ID (default: biggest current or recent event)")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--round", help="Lichess round ID, or a game number in --event (default: 2026 World Championship)")
    source.add_argument("--pgn", type=Path, help="analyse game positions from a local PGN")
    source.add_argument("--analysis", action="store_true", help="pair native Stockfish with a private /analysis board")
    parser.add_argument("--once", action="store_true", help="fetch a single PGN snapshot instead of streaming")
    parser.add_argument("--serve", action="store_true", help="also show the feed in a local browser")
    parser.add_argument("--publish-url", help="publish analysis to an HTTPS Flagfall Worker /publish endpoint")
    parser.add_argument("--port", type=positive_int, default=8765, help="browser viewer port (default: 8765)")
    parser.add_argument("--engine", type=Path, help="path to native Stockfish (default: pinned install, then PATH)")
    parser.add_argument("--threads", type=positive_int, help="engine threads (default: available CPUs)")
    parser.add_argument("--hash", type=positive_int, help="hash in MiB (default: one eighth of available total RAM)")
    parser.add_argument("--seconds", type=positive_seconds, help="limit search time per position (default: continuous)")
    parser.add_argument("--multipv", type=positive_int, default=3, help="number of candidate lines (default: 3)")
    parser.add_argument("--no-explorer", action="store_true", help="skip Lichess Masters database lookups")
    parser.add_argument("--syzygy", type=Path, help="optional local Syzygy tablebase directory")
    parser.add_argument("--predictor", metavar="COMMAND", help="with --analysis, a local program that predicts a player's moves")
    parser.add_argument("--predictor-name", metavar="NAME", help="the player whose moves --predictor predicts")
    args = parser.parse_args(arguments)
    if args.analysis and (not args.publish_url or args.serve or args.once or args.event):
        parser.error("--analysis requires --publish-url and cannot be combined with --serve, --once, or another event")
    if bool(args.predictor) != bool(args.predictor_name) or (args.predictor and not args.analysis):
        parser.error("--predictor and --predictor-name must be used together, with --analysis")
    if args.predictor_name and not re.fullmatch(r"[ -~]{1,60}", args.predictor_name):
        parser.error("--predictor-name must be 1 to 60 ASCII characters")
    if args.event and not re.fullmatch(r"[A-Za-z0-9]{8}", args.event):
        parser.error("--event must be an 8-character Lichess ID")
    if args.round and not re.fullmatch(r"[A-Za-z0-9]{8}|[1-9][0-9]{0,2}", args.round):
        parser.error("--round must be an 8-character Lichess ID or a game number")
    if args.port > 65535:
        parser.error("--port must be at most 65535")
    if args.publish_url:
        try:
            url = urlsplit(args.publish_url)
        except ValueError as error:
            parser.error(f"Invalid --publish-url: {error}")
        if (url.scheme != "https" or not url.hostname or url.username is not None or
                url.path != "/publish" or url.query or url.fragment):
            parser.error("--publish-url must be an HTTPS /publish URL without credentials, query, or fragment")
        if not os.environ.get("FLAGFALL_PUBLISH_TOKEN"):
            parser.error("--publish-url requires FLAGFALL_PUBLISH_TOKEN")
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
    restore_system_libraries()
    raise SystemExit(main())
