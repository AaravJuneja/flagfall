# Verification

## Getting the score

- Lichess: [Export one game](https://lichess.org/api#tag/games/GET/game/export/{gameId}) or the PGN download on the game page. Chess.com: the game's PGN share/export, or the player's [public monthly archive](https://www.chess.com/news/view/published-data-api#pubapi-endpoint-games-archive).
- Flagfall: **Download PGN** in Watch exports moves, clocks, and evaluations. The pinned native engine and the project's `uv` environment can run the probe below.
- `[%clk]` is time remaining, not time spent. A bare PGN result doesn't say why the game ended.

## Local probe

Run the examples from the Flagfall checkout. The probe rebuilds a position with [python-chess](https://python-chess.readthedocs.io/) and optionally asks a UCI engine. Use `.engine/stockfish.exe` on Windows or pass the path to another local engine.

```sh
# Position before White's 16th move: FEN, played move, legal moves.
uv run --locked python .opencode/skills/gotham-chess/scripts/probe.py --pgn game.pgn --before 16w

# Engine's top lines, plus a search limited to the played move.
uv run --locked python .opencode/skills/gotham-chess/scripts/probe.py --pgn game.pgn --before 6b --engine .engine/stockfish --try Bxd1

# A standalone position.
uv run --locked python .opencode/skills/gotham-chess/scripts/probe.py --fen '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'
```

Use `--game N` for a PGN with several games. Without `--before`, it shows the final position. Scores are from White's point of view. Adjust `--depth` and `--lines` for the engine search, or add `--time` if you want a time limit.

## Making the lines land

- Compare the engine's best line with the played move from the same position, including the opponent's best reply. If a quick search and a deeper one disagree, go with the deeper one.
- Before screaming about a sacrifice, check what happens when it's declined. The sacrifice that works either way is the one that earns THE ROOOOOK.
- A simple winning move often teaches better than a 20-move engine line.
