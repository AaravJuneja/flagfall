import asyncio
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import chess

from chess_live import (
    MastersExplorer,
    biggest_event,
    parse_games,
    pgn_frames,
    snapshot,
    watch,
)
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
        game, = parse_games(START + "1. e4 {Comment} {[%clk 1:59:59]} e5 {[%clk 1:59:58]} (1... c5) 2. Nf3 *")
        board, position = snapshot(game)
        self.assertEqual(position["last_move"], "2. Nf3")
        self.assertEqual(position["last_move_uci"], "g1f3")
        self.assertEqual(position["moves"], ["e4", "e5", "Nf3"])
        self.assertEqual(position["clocks"], {"white": 7199, "black": 7198})
        self.assertEqual(position["move_clocks"], [7199, 7198, None])
        self.assertEqual([move.uci() for move in board.move_stack], ["e2e4", "e7e5", "g1f3"])

        game, = parse_games(START + "1. e4 e5 2. Nf3 Nc6 *")
        self.assertEqual(snapshot(game)[1]["last_move"], "2...Nc6")

    async def test_biggest_event_prefers_a_recent_world_title_until_an_equal_event_starts(self):
        day = 86_400_000
        now = time.time() * 1000

        def entry(name, tier, start, end):
            return {"tour": {"name": name, "tier": tier, "dates": [now + start * day, now + end * day]}, "round": {}}

        open_event = entry("City Open", 4, -2, 2)
        finished = [entry("Online Show", 5, -1, -1), entry("World Blitz Championship", 5, -3, -3)]
        for active, title_age, expected in (
            ([open_event], -3, "World Blitz Championship"),
            ([open_event, entry("Elite Masters", 5, -1, 9)], -3, "Elite Masters"),
            ([open_event, entry("Elite Masters", 5, 1, 9)], -3, "World Blitz Championship"),
            ([open_event], -20, "City Open"),
        ):
            finished[1]["tour"]["dates"] = [now + title_age * day]
            past = finished if title_age == -3 else finished[1:]
            client = MagicMock()
            response = client.get.return_value.__aenter__.return_value
            response.raise_for_status = MagicMock()
            response.json = AsyncMock(return_value={"active": active, "past": {"currentPageResults": past, "nextPage": None}})
            self.assertEqual((await biggest_event(client))["name"], expected)

    async def test_masters_castling_matches_stockfish_uci_and_reuses_position(self):
        board = chess.Board("r3k2r/ppp2ppp/2n5/3pp3/3PP3/2N5/PPP2PPP/R3K2R w KQkq - 0 7")
        client = MagicMock()
        response = client.get.return_value.__aenter__.return_value
        response.raise_for_status = MagicMock()
        response.json = AsyncMock(return_value={
            "white": 8, "draws": 4, "black": 3,
            "moves": [{"uci": "e1h1", "white": 3, "draws": 3, "black": 2}],
        })
        explorer = MastersExplorer(client)
        first = await explorer.lookup(board, "first")
        board.fullmove_number += 1
        again = await explorer.lookup(board, "first")
        self.assertEqual(first, {"games": 15, "moves": {"e1g1": {"move": "O-O", "games": 8}}})
        self.assertEqual(again, first)
        client.get.assert_called_once()

    async def test_empty_masters_result_stops_only_the_current_game_line(self):
        client = MagicMock()
        response = client.get.return_value.__aenter__.return_value
        response.raise_for_status = MagicMock()
        empty = {"white": 0, "draws": 0, "black": 0, "moves": []}
        found = {**empty, "white": 3}
        response.json = AsyncMock(side_effect=[TimeoutError(), empty, found, found])
        explorer = MastersExplorer(client)
        board = chess.Board()
        board.push_san("Nf3")
        self.assertIsNone(await explorer.lookup(board, "first"))
        self.assertEqual(await explorer.lookup(board, "first"), {"games": 0, "moves": {}})

        board.push_san("d5")
        self.assertIsNone(await explorer.lookup(board, "first"))
        self.assertEqual(client.get.call_count, 2)
        self.assertEqual(await explorer.lookup(board, "second"), {"games": 3, "moves": {}})
        self.assertEqual(await explorer.lookup(board, "first"), {"games": 3, "moves": {}})
        self.assertEqual(client.get.call_count, 3)

        board.pop()
        board.pop()
        board.push_san("d4")
        self.assertEqual(await explorer.lookup(board, "first"), {"games": 3, "moves": {}})
        self.assertEqual(client.get.call_count, 4)

    async def test_a_new_move_replaces_an_unfinished_analysis(self):
        started = asyncio.Event()
        cancelled = asyncio.Event()
        viewer = Viewer()

        async def feed(*_):
            yield START + "1. e4 *"
            await started.wait()
            yield START + "1. e4 e5 *"
            await asyncio.Event().wait()

        async def search(_engine, board, _game_id, _args, publish, _cache):
            if len(board.move_stack) == 1:
                started.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()
            else:
                publish([{"eval": "+0.20", "depth": 12, "move": "Nf3", "pv": "2. Nf3"}], "searching")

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

    async def test_earlier_positions_keep_their_best_line(self):
        viewer = Viewer()
        searched = asyncio.Event()

        async def feed(*_):
            yield START + "1. e4 *"
            await searched.wait()
            yield START + "1. e4 e5 *"
            yield START + "1. e4 e5 2. Nf3 *"
            await asyncio.Event().wait()

        async def search(_engine, board, _game_id, _args, publish, _cache):
            if len(board.move_stack) == 1:
                publish([{"eval": "+0.30", "depth": 20, "move": "c5", "pv": "1... c5"}], "searching")
                searched.set()

        with patch("chess_live.live_frames", feed), patch("chess_live.analyse", search):
            task = asyncio.create_task(watch(None, None, None, None, viewer))
            try:
                async with asyncio.timeout(3):
                    while len(next(iter(viewer.games.values()), {}).get("moves", [])) < 3:
                        await viewer.changed.wait()
                position = next(iter(viewer.games.values()))
                self.assertEqual(position["evals"], [None, ["+0.30", "c5", 20], None])
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
