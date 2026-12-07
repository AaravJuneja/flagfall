# Flagfall

Follow championship chess move by move with Stockfish running on your own computer. Flagfall defaults to the [2026 FIDE World Chess Championship](https://lichess.org/broadcast/fide-world-chess-championship-2026/qfkdt8mn) on Lichess.

## Run locally

Requires [uv](https://docs.astral.sh/uv/) and Python 3.11 or newer. The installer below needs `curl`, `tar`, and `sha256sum` and supports Linux on x86-64 and ARM64. On other platforms, [download Stockfish 19](https://github.com/official-stockfish/Stockfish/releases/tag/sf_19) and pass `--engine /path/to/stockfish`.

```sh
sh scripts/install-stockfish.sh
uv sync --locked
uv run --locked python chess_live.py
```

The default command follows the whole event, including new rounds as they begin. To follow a specific board feed, use `--round 11` or an 8-character Lichess round ID. Use `--event` with an 8-character Lichess tournament ID to follow another event. `Ctrl+C` stops the feed.

```sh
# Analyse the last position of Game 10 and exit.
uv run --locked python chess_live.py --once --round 10

# Follow Game 11 with three candidate lines.
uv run --locked python chess_live.py --round 11 --multipv 3

# Analyse a saved PGN with no network connection.
uv run --locked python chess_live.py --pgn match.pgn
```

The default search spends 4 seconds per position with up to 6 threads, 512 MiB hash, and one principal variation for the strongest main line at that time budget. Use `--threads`, `--hash`, `--seconds`, and `--multipv` to tune that tradeoff. `--syzygy /path/to/tables` enables optional local endgame tablebases. Positive evaluations favor White. Clocks are the last samples published by the broadcast.

## Feed and engine choices

- [Stockfish 19](https://stockfishchess.org/blog/2026/stockfish-19/) is the stable upstream release and ranked first on the [December 4 CCRL 40/15 list](https://computerchess.org.uk/4040/rating_list_all.html). The installer verifies the pinned release archive against the upstream SHA-256 digest. NNUE is embedded in the executable.
- Lichess documents [tournament and round PGN streams](https://lichess.org/api#tag/broadcasts/GET/api/stream/broadcast/tour/{broadcastTourId}.pgn). Flagfall keeps one stream open, rebuilds positions with their full move history, and sends them to one native UCI process. On disconnect it backs off and reconnects. On HTTP 429 it waits at least 60 seconds. The public championship stream works without a token. For authenticated access, set `LICHESS_TOKEN` to a Lichess token with `study:read` scope.
- [Chess.com Events](https://www.chess.com/events/2026-fide-chess-world-championship/games) covers the same match. Its [PubAPI](https://www.chess.com/news/view/published-data-api) does not document a live move-by-move endpoint for this over-the-board event. [The Week in Chess](https://theweekinchess.com/chessnews/events/world-chess-championship-2026) publishes a separate PGN backup that can be downloaded and opened with `--pgn`.

## What already exists

- [Lichess Broadcasts](https://lichess.org/broadcast/fide-world-chess-championship-2026/qfkdt8mn) and [World Chess](https://worldchess.com/watch/fide-world-chess-championship-2026) already offer live boards and evaluations. Use them if you just want to watch.
- [ChessDada](https://chessdada.com/world-championship-2026.html) uses the Lichess broadcast with Lichess cloud evaluations. The [Lichess external engine reference](https://github.com/lichess-org/external-engine) can connect a native engine to the Lichess analysis board; its API is marked alpha.
- Flagfall combines automatic broadcast following with a pinned, tunable native engine and local terminal output.

## Development

```sh
uv run --locked python -m unittest discover -s tests
```

Flagfall is licensed under [GPL-3.0-or-later](LICENSE). [Stockfish's source](https://github.com/official-stockfish/Stockfish/tree/sf_19) is available upstream.
