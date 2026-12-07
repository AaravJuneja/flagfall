import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from chess_live import parse_games, pgn_frames, snapshot, watch
from viewer import Viewer

START = '[Event "Test"]\n[White "Gukesh D"]\n[Black "Sindarov, Javokhir"]\n\n'


class FeedTests(unittest.IsolatedAsyncioTestCase):
    async def test_stream_frames_across_chunk_boundaries(self):
        first = (START + "1. e4 *").encode()
        second = (START.replace("Gukesh D", "José") + "1. e4 e5 *").encode()
        split = second.index(b"\xc3") + 1

        async def chunks():
            for chunk in (b" ", first + b"\n", b"\n\n " + second[:split], second[split:] + b"\n\n\n"):
                yield chunk

        response = SimpleNamespace(content=SimpleNamespace(iter_any=chunks))
        self.assertEqual([frame async for frame in pgn_frames(response)], [first.decode(), second.decode()])

    def test_snapshot_keeps_history_and_last_clock_for_each_player(self):
        game, = parse_games(START + "1. e4 {[%clk 1:59:59]} e5 {[%clk 1:59:58]} 2. Nf3 *")
        board, position = snapshot(game)
        self.assertEqual(position["last_move"], "2. Nf3")
        self.assertEqual(position["last_move_uci"], "g1f3")
        self.assertEqual(position["moves"], ["e4", "e5", "Nf3"])
        self.assertEqual(position["clocks"], {"white": 7199, "black": 7198})
        self.assertEqual([move.uci() for move in board.move_stack], ["e2e4", "e7e5", "g1f3"])

    async def test_a_new_move_replaces_an_unfinished_analysis(self):
        started = asyncio.Event()
        cancelled = asyncio.Event()
        viewer = Viewer()

        async def feed(*_):
            yield START + "1. e4 *"
            await started.wait()
            yield START + "1. e4 e5 *"
            await asyncio.Event().wait()

        async def search(_engine, board, _game_id, _args, publish):
            if len(board.move_stack) == 1:
                started.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()
            else:
                publish([{"eval": "+0.20", "depth": 12, "pv": "2. Nf3"}], "searching")

        with patch("chess_live.live_frames", feed), patch("chess_live.analyse", search):
            task = asyncio.create_task(watch(None, None, None, None, viewer))
            try:
                async with asyncio.timeout(3):
                    await cancelled.wait()
                    while not next(iter(viewer.games.values()))["lines"]:
                        await viewer.changed.wait()
                position = next(iter(viewer.games.values()))
                self.assertEqual(position["last_move_uci"], "e7e5")
                self.assertEqual(position["analysis_state"], "searching")
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
