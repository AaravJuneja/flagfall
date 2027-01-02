import asyncio
import os
import shlex
import sys
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import chess
import chess.engine
from aiohttp import web
from aiohttp.test_utils import TestServer

from analysis_cache import AnalysisCache
from chess_live import analyse, analysis_session, format_lines, history_evals
from predictor import Predictor

FAKE_PREDICTOR = """
import json, sys
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    if request["moves"] == ["crash"]:
        sys.exit(1)
    print(json.dumps({"id": "stale", "moves": []}), flush=True)
    print(json.dumps({"id": request["id"], "moves": [{"uci": "c7c5", "p": 0.6}], "sent": sorted(request)}), flush=True)
"""


class AnalysisTests(unittest.IsolatedAsyncioTestCase):
    async def test_scratch_search_relays_candidates_for_the_requested_position(self):
        posted = asyncio.get_running_loop().create_future()
        closed = asyncio.Event()
        revision = "c4c994a1-569c-463e-bd1a-c11f816fc69d"

        async def relay(request):
            self.assertEqual(request.headers["Authorization"], "Bearer test-token")
            self.assertEqual(request.headers["X-Flagfall-Threads"], "1")
            self.assertEqual(request.headers["X-Flagfall-Hash"], "16")
            socket = web.WebSocketResponse()
            await socket.prepare(request)
            await socket.send_json({"id": revision, "fen": chess.STARTING_FEN, "moves": ["e2e4"]})
            async for message in socket:
                posted.set_result(message.json())
            closed.set()
            return socket

        app = web.Application()
        app.router.add_get("/analysis/engine", relay)
        move = chess.Move.from_uci("c7c5")
        search = chess.engine.AnalysisResult()
        search.post({"depth": 12, "pv": [move], "score": chess.engine.PovScore(chess.engine.Cp(-20), chess.BLACK)})
        search.set_finished(chess.engine.BestMove(move, None))
        engine = SimpleNamespace(analysis=AsyncMock(return_value=search))

        async with TestServer(app) as server:
            args = SimpleNamespace(publish_url=str(server.make_url("/publish")), multipv=1, seconds=1, predictor=None)
            with patch.dict(os.environ, {"FLAGFALL_PUBLISH_TOKEN": "test-token"}), patch("builtins.print"):
                session = asyncio.create_task(analysis_session(engine, args, None, {"threads": 1, "hash_mib": 16}))
                try:
                    result = await asyncio.wait_for(posted, 3)
                finally:
                    session.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await session

        self.assertEqual(result["id"], revision)
        self.assertEqual(result["state"], "complete")
        self.assertEqual(result["lines"][0]["pv"], "1... c5")
        self.assertTrue(closed.is_set())
        self.assertEqual(engine.analysis.await_args.args[0].peek().uci(), "e2e4")

    async def test_predictions_reach_the_board_that_asked(self):
        revision = "c4c994a1-569c-463e-bd1a-c11f816fc69d"
        guessed = asyncio.get_running_loop().create_future()

        async def relay(request):
            self.assertEqual(request.headers["X-Flagfall-Predictor"], "A. Player")
            socket = web.WebSocketResponse()
            await socket.prepare(request)
            await socket.send_json({"id": revision, "fen": chess.STARTING_FEN, "moves": ["e2e4"], "guess": True})
            async for message in socket:
                if "guess" in (data := message.json()) and not guessed.done():
                    guessed.set_result(data)
            return socket

        app = web.Application()
        app.router.add_get("/analysis/engine", relay)
        engine = SimpleNamespace(analysis=AsyncMock(side_effect=lambda *_, **__: chess.engine.AnalysisResult()))
        async with TestServer(app) as server:
            args = SimpleNamespace(publish_url=str(server.make_url("/publish")), multipv=1, seconds=None,
                                   predictor=shlex.join([sys.executable, "-c", FAKE_PREDICTOR]), predictor_name="A. Player")
            with patch.dict(os.environ, {"FLAGFALL_PUBLISH_TOKEN": "test-token"}), patch("builtins.print"):
                session = asyncio.create_task(analysis_session(engine, args, None, {"threads": 1, "hash_mib": 16}))
                try:
                    result = await asyncio.wait_for(guessed, 10)
                finally:
                    session.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await session
        self.assertEqual(result, {"id": revision, "lines": [], "guess": {
            "moves": [{"uci": "c7c5", "p": 0.6}], "sent": ["fen", "id", "moves"]}})

    async def test_predictor_reports_a_crash_and_restarts(self):
        replies = asyncio.Queue()
        predictor = Predictor(shlex.join([sys.executable, "-c", FAKE_PREDICTOR]))
        try:
            predictor.ask({"id": "a", "moves": ["crash"]}, replies.put)
            self.assertEqual(await asyncio.wait_for(replies.get(), 10), {"id": "a", "error": "The move predictor stopped"})
            predictor.ask({"id": "b", "moves": []}, replies.put)
            self.assertEqual((await asyncio.wait_for(replies.get(), 10))["id"], "b")
            process = predictor.process
            with patch("predictor.IDLE_SECONDS", 0.05):
                predictor.ask({"id": "c", "moves": []}, replies.put)
                self.assertEqual((await asyncio.wait_for(replies.get(), 10))["id"], "c")
                await asyncio.wait_for(predictor.task, 10)
            self.assertEqual(process.returncode, 0)
        finally:
            await predictor.close()

    def test_best_line_keeps_the_full_variation(self):
        board = chess.Board()
        score = chess.engine.PovScore(chess.engine.Cp(0), chess.WHITE)
        variations = [
            [chess.Move.from_uci(uci) for uci in sequence.split()]
            for sequence in (
                "e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 d7d6",
                "d2d4 d7d5 c2c4 e7e6 b1c3 g8f6 c1g5 f8e7 e2e3 e8g8 g1f3 b8d7",
            )
        ]
        best, alternative = format_lines(board, [{"score": score, "pv": pv} for pv in variations])
        self.assertEqual(best["pv"], board.variation_san(variations[0]))
        self.assertEqual(alternative["pv"], board.variation_san(variations[1][:10]))

    async def test_restart_restores_depth_until_a_deeper_iteration_completes(self):
        board = chess.Board()
        args = SimpleNamespace(multipv=2, seconds=None)
        moves = [chess.Move.from_uci(uci) for uci in ("e2e4", "d2d4")]

        async def search(cache, iterations):
            result = chess.engine.AnalysisResult()
            for depth, ranks in iterations:
                for rank in ranks:
                    result.post({
                        "depth": depth, "multipv": rank, "pv": [moves[rank - 1]],
                        "score": chess.engine.PovScore(chess.engine.Cp(20 - rank), chess.WHITE),
                    })
            result.set_finished(chess.engine.BestMove(moves[0], None))
            engine = SimpleNamespace(analysis=AsyncMock(return_value=result))
            updates = []

            def publish(lines, state):
                updates.append((state, [line["depth"] for line in lines]))

            await analyse(engine, board, "test", args, publish, cache)
            return updates

        with TemporaryDirectory() as directory:
            path = Path(directory) / "analysis.sqlite3"
            with closing(AnalysisCache(path, "Stockfish test")) as cache:
                await search(cache, [(18, [1, 2])])
            with closing(AnalysisCache(path, "Stockfish test")) as cache:
                updates = await search(cache, [(10, [1, 2]), (19, [1])])
                self.assertEqual(updates, [("restoring", [18, 18]), ("paused", [18, 18])])
                updates = await search(cache, [(10, [1, 2]), (19, [1]), (20, [1, 2])])
                self.assertEqual(updates, [
                    ("restoring", [18, 18]), ("searching", [20, 20]), ("complete", [20, 20]),
                ])

                later = board.copy()
                later.push_san("e4")
                self.assertEqual(history_evals(later, ["e4"], {}, cache, args.multipv), [["+0.19", "e4", 20]])
