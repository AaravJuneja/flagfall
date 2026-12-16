"""Inspect one replayed chess position and optionally compare Stockfish lines."""

import argparse
import re

import chess
import chess.engine
import chess.pgn


def position_from_pgn(path, game_number, before):
    if game_number < 1:
        raise ValueError("--game needs a positive game number")
    with open(path, encoding="utf-8-sig") as pgn:
        for _ in range(game_number):
            game = chess.pgn.read_game(pgn)
            if game is None:
                raise ValueError("could not find the requested game in the PGN")
    if game.errors:
        raise ValueError(f"PGN contains a parse error: {game.errors[0]}")

    board = game.board()
    if board.uci_variant != "chess":
        raise ValueError("probe supports standard chess and Chess960 only")
    if before is None:
        return game.end().board(), None
    match = re.fullmatch(r"([1-9][0-9]*)([wb])", before)
    if match is None:
        raise ValueError("--before needs a move number and color, such as 16w or 6b")
    target_ply = 2 * (int(match[1]) - 1) + (match[2] == "b")
    for move in game.mainline_moves():
        if board.ply() == target_ply:
            return board, board.san(move)
        board.push(move)
    raise ValueError(f"position before {before} is outside the game")


def print_line(board, label, info):
    moves = board.variation_san(info["pv"])
    print(f"{label}: {info['score'].white()} (White POV), depth {info['depth']}: {moves}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--pgn", help="local PGN file")
    source.add_argument("--fen", help="standalone position")
    parser.add_argument("--game", type=int, default=1, help="one-based game number in the PGN")
    parser.add_argument("--before", help="position before a numbered move, such as 6b")
    parser.add_argument("--engine", help="local UCI engine executable or PATH name")
    parser.add_argument("--depth", type=int, default=16)
    parser.add_argument("--time", type=float, help="optional search time in seconds")
    parser.add_argument("--lines", type=int, default=3, help="number of candidate lines to request")
    parser.add_argument("--try", dest="candidate", help="also search only this SAN move")
    args = parser.parse_args()

    try:
        if args.depth < 1 or args.lines < 1 or (args.time is not None and args.time <= 0):
            raise ValueError("--depth, --lines and --time need positive values")
        if args.pgn is not None:
            board, played = position_from_pgn(args.pgn, args.game, args.before)
        else:
            board, played = chess.Board(args.fen), None
            if not board.is_valid():
                raise ValueError(f"invalid position: {board.fen()}")
        print(f"FEN: {board.fen()}\nTo move: {chess.COLOR_NAMES[board.turn]}")
        if played:
            print(f"Played: {played}")
        print("Legal moves:", " ".join(sorted(board.san(m) for m in board.legal_moves)) or "none")
        outcome = board.outcome()
        if outcome is not None:
            print(f"Board outcome: {outcome.result()} ({outcome.termination.name.lower()})")
        elif args.engine:
            limit = chess.engine.Limit(depth=args.depth, time=args.time)
            with chess.engine.SimpleEngine.popen_uci(args.engine) as engine:
                time_limit = f", max {args.time:g} s per search" if args.time is not None else ""
                print(f"Engine: {engine.id.get('name', args.engine)} (depth {args.depth}{time_limit})")
                for index, info in enumerate(engine.analyse(board, limit, multipv=args.lines), start=1):
                    print_line(board, f"Line {index}", info)
                if args.candidate:
                    candidate = board.parse_san(args.candidate)
                    info = engine.analyse(board, limit, root_moves=[candidate])
                    print_line(board, f"Try {board.san(candidate)}", info)
    except (ValueError, OSError, chess.engine.EngineError) as error:
        parser.exit(1, f"{parser.prog}: {error}\n")


if __name__ == "__main__":
    main()
