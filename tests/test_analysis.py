import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock

import chess
import chess.engine

from analysis_cache import AnalysisCache
from chess_live import analyse, history_evals


class AnalysisTests(unittest.IsolatedAsyncioTestCase):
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
