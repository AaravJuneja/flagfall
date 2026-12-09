<p align="center">
  <img src="./brand/hero.svg" alt="Flagfall" width="100%" />
</p>

Follow the [2026 FIDE World Chess Championship](https://lichess.org/broadcast/fide-world-chess-championship-2026/qfkdt8mn) with Stockfish running on your computer, or browse other public Lichess broadcasts and games with free cloud analysis. [Watch live games](https://chess.squeakyfiddlepro.me/) or [analyse your own positions](https://chess.squeakyfiddlepro.me/analysis/).

## Setup

### Download `chess`

Get the archive for your system from the [latest GitHub release](https://github.com/AaravJuneja/flagfall/releases/latest). The filename includes its Stockfish build tag and platform:

| Archive suffix | System |
|---|---|
| `linux-x64.zip` | Linux x86-64 with glibc 2.35 or newer |
| `macos-arm64.zip` | Apple Silicon macOS |
| `windows-x64.zip` | Windows x86-64 |

Compare the archive's SHA-256 with `SHA256SUMS` on the release page, then extract `chess` (`chess.exe` on Windows) into a directory on your `PATH`. The binary includes the local viewer and runs without a checkout, Python, uv, or Bun. The macOS build is not notarized. If macOS blocks the first launch, see [Apple's Open Anyway instructions](https://support.apple.com/en-us/102445).

```sh
chess install-engine
chess --serve
chess --pgn match.pgn
```

The binary installs Stockfish under `$XDG_DATA_HOME/flagfall` (default `~/.local/share/flagfall`) on Linux, `~/Library/Application Support/Flagfall` on macOS, or `%LOCALAPPDATA%\Flagfall` on Windows. It checks there before searching `PATH`; use `--engine` to choose another build. The CLI options below are the same for `chess` and the checkout command `uv run --locked python chess_live.py`.

### Update an installed binary

Run `chess update` for subsequent releases. It verifies the downloaded archive against the release checksum, replaces the executable, and installs the new release's pinned engine. Stop running Flagfall sessions first and keep `chess` in a directory you can write to. On Windows, let the replacement finish in the terminal before starting another session. The update keeps your settings and existing checkpoints. The new engine starts its own checkpoints.

### Run from a checkout

Requires [uv](https://docs.astral.sh/uv/) and Python 3.11 or newer. Run these commands from the checkout in a Linux or macOS terminal or in Windows PowerShell:

```sh
uv sync --locked
uv run --locked python scripts/install-stockfish.py
uv run --locked python chess_live.py --serve
```

The installer checks the SHA-256 of the [official Stockfish archive](https://stockfishchess.org/download/) and verifies the UCI handshake before replacing an existing engine. Use a native build of Python for your machine.

| Platform | Supported builds | Install location |
|---|---|---|
| Linux (glibc) | x86-64, ARM64, RISC-V 64 | `.engine/stockfish` |
| macOS | Intel and Apple Silicon | `.engine/stockfish` |
| Windows | x86-64 and ARM64 | `.engine/stockfish.exe` |

Use `--engine` to select a specific executable, for example `--engine "C:\Chess Engines\stockfish.exe"` in PowerShell. Without it, Flagfall looks for the pinned install in `.engine/` and then searches `PATH` for `stockfish` (or `stockfish.exe` on Windows). You can skip the installer if Stockfish is already on `PATH`, for example after `brew install stockfish` on macOS. On Alpine Linux, use your distro's Stockfish package or a custom build. If `uv` is unavailable, you can run `scripts/install-stockfish.py` directly with Python 3.11 or newer to install the engine.

Open [http://127.0.0.1:8765](http://127.0.0.1:8765) for the board, clocks, moves, and analysis. Use `--port` to pick another port, or omit `--serve` for terminal output only. The viewer listens on your machine and can run alongside the terminal.

For local replay, phase accuracy, Lichess browsing, and the interactive analysis board, install [Bun](https://bun.sh) and run `bun install --frozen-lockfile && bun run build` in the repo. The hosted viewer already includes this build.

### Run `chess` from any directory

Replace the repo path in one of these shell functions. Save it in your shell startup file (`~/.bashrc`, `~/.zshrc`, or your PowerShell `$PROFILE`) to use `chess` in new terminals. An existing launcher can still be used.

```sh
chess() {
    uv run --locked --project "/absolute/path/to/flagfall" python "/absolute/path/to/flagfall/chess_live.py" "$@"
}
```

```powershell
function chess {
    $repo = 'C:\Projects\flagfall'
    uv run --locked --project $repo python "$repo/chess_live.py" @args
}
```

## Following a feed

The default command follows the whole championship, including new rounds as they begin. To follow a specific board feed, use `--round 11` or an 8-character Lichess round ID. Use `--event` with an 8-character Lichess tournament ID to follow another event. `Ctrl+C` stops the feed.

```sh
# Give the last position of Game 10 a short scan, then exit.
uv run --locked python chess_live.py --once --round 10 --seconds 4

# Keep analysing the last position of Game 10 in the browser until Ctrl+C.
uv run --locked python chess_live.py --serve --once --round 10

# Follow Game 11 and focus the search budget on one candidate line.
uv run --locked python chess_live.py --round 11 --multipv 1

# Analyse a saved PGN with no network connection.
uv run --locked python chess_live.py --pgn match.pgn
```

### Manual PGN fallback

If the Lichess broadcast is unavailable, download the [championship PGN from The Week in Chess](https://theweekinchess.com/assets/files/pgn/wch26.pgn) and open it with `--pgn`, adding `--serve` for the board. This opens a saved copy of the games. Flagfall keeps following Lichess when you run it without `--pgn`.

## Analysis

### Your own positions

Open [the analysis board](https://chess.squeakyfiddlepro.me/analysis/) to play either side from the starting position or load a standard chess FEN. Click or drag pieces. With the board focused, use the arrow keys to move between squares and Enter or Space to select one. Use the move list, the controls under the board, or `←` and `→` outside the board to step back. Play a different move to start a variation. The original continuation stays in the list beside the move where the lines diverge. Click a variation to switch to it, then step forward to pick up its saved continuation. All branches and your viewed position survive a reload in the same tab. Resetting the board or loading a new FEN asks before clearing your moves.

If your `chess` launcher is configured to publish, run `chess --analysis` and open the private link it prints. Otherwise, set the [publish token](#cloudflare-workers) and give the CLI your Worker's endpoint:

```sh
uv run --locked python chess_live.py --analysis --publish-url https://your-hostname/publish
```

Native Stockfish searches the position you are viewing and shares checkpoints with broadcast analysis. Click a candidate to play its first move. Closing the analysis tab pauses the search. `Ctrl+C` ends the session. Anyone with the private link can use that session while it is running. Eligible endgame FENs are also sent to the Lichess tablebase; a proven result leads the display.

The board works without an engine session. The standalone `--serve` viewer serves the board locally, while native pairing uses a deployed Worker. Running scratch analysis alongside a broadcast starts a separate Stockfish process; use `--threads` and `--hash` to divide your machine's resources if needed.

### Broadcast analysis

Stockfish searches continuously and shows up to three candidate lines by default. **Best move** shows the full continuation returned by the engine, which can change as the search deepens. Alternative lines show up to ten half-moves. If several boards update, the most recently changed position gets the engine. With a multi-game PGN or round snapshot, continuous mode analyses the last game. `--seconds N` limits each search. A terminal-only PGN or `--once` run then exits when analysis finishes.

Continuous analysis saves the deepest complete set of lines in local SQLite under `$XDG_STATE_HOME/flagfall` (default `~/.local/state/flagfall`). On restart with the same engine build, Flagfall shows saved lines for the same position and move history until Stockfish goes deeper. Each build has its own checkpoints. Checkpoints saved before full continuations were supported still show their original, shorter lines until a deeper search completes.

The Masters explorer shows the most played moves in the current position and adds historical play rates to matching Stockfish lines. Each percentage is the share of games in the [Lichess Masters database](https://lichess.org/api#tag/opening-explorer/GET/masters) that continued with that move. After a confirmed miss, Flagfall skips further requests along that game line and keeps any matches it has already cached. Use `--no-explorer` to skip the lookups. Local `--pgn` analysis works offline and does not query the explorer.

The engine uses all CPU threads available to the process and sets its hash to one eighth of the machine's usable total RAM, within Stockfish's limits. Automatic sizing respects CPU affinity and Linux cgroup v2 limits. Use `--threads`, `--hash`, and `--multipv` to override the defaults, or pass `--syzygy /path/to/tables` for local endgame tablebases.

## Browser viewer

### Board marks

Right-click a square to highlight it, or right-click and drag between squares to draw an arrow. Green is the default. Hold `Ctrl` or `Shift` for red, `Alt` for blue, or combine them for orange. Repeat a mark in the same color to remove it. Left-click the board or press `Esc` to clear all marks. Annotations stay in your browser and clear when the position changes.

### Reviewing a game

Click any move, use the arrows under the move list, or press `←` and `→` to step through earlier positions. **Latest position** returns to the game. In review, each clock shows that player's last recorded time at or before the viewed position and stays frozen. Flagfall shows the saved best move and evaluation when available, then checks the remote sources described under [Remote analysis](#remote-analysis). **Run free analysis** covers uncached standard positions. **Open in Lichess analysis** opens the shown position on Lichess. A `+N` next to a player is their material lead in pawns.

### Move labels and accuracy

Moves are marked `?!` inaccuracy, `?` mistake, or `??` blunder using [Lichess's open formula](https://github.com/lichess-org/lila/blob/master/modules/tree/src/main/Advice.scala): the drop in the mover's winning chances between the evaluations before and after the move. Once every position in a game has an evaluation, each player's accuracy appears under the moves, computed as on [Lichess](https://lichess.org/page/accuracy). Championship games get evaluations from the local engine as it follows them. A public Lichess game opened by link uses Lichess's computer analysis when the game has one. Other broadcast games only gain labels from cloud results as you step through moves, so their accuracy usually stays hidden. Labels such as Brilliant and Great are Chess.com features without a published formula, so Flagfall leaves them out.

For standard games that start from the usual initial position, open **Accuracy by phase** under the overall scores. Flagfall uses [Scalachess's phase rules](https://github.com/lichess-org/scalachess/blob/master/core/src/main/scala/Divider.scala) to split the game by piece development and remaining material. It uses the same evaluations as the overall score, so opening the breakdown makes no analysis requests.

**Download PGN** saves the whole game with the available evaluations and clocks (`[%eval]` and `[%clk]`), the marks `$6`, `$2`, and `$4` for inaccuracies, mistakes, and blunders, and the recommended move where known.

### Evaluations and clocks

Positive evaluations favor White. An evaluation of 0.00 means Stockfish rates the position as equal at the displayed depth. In a live broadcast, the side-to-move clock counts down from Lichess's last sample. It freezes if the feed disconnects and resyncs on new clock or move data. The display is an estimate between samples.

### Other Lichess games

Select the event name above the board to browse Lichess broadcasts, or paste a public Lichess broadcast or game link. Choose a round, then any board in that round. Click the Flagfall wordmark to return to the championship.

Other games use [Lichess cloud evaluations](https://lichess.org/api#tag/analysis/GET/api/cloud-eval) and, when Sesse covers them, the same [remote analysis](#remote-analysis) as the championship. For an uncached standard position, **Run free analysis** requests a depth-15 line, the deepest it allows, from [Stockfish Online](https://stockfish.online/) under its noncommercial terms. The browser shows the full best line the provider returns. No account or billing is needed. Flagfall checks only the viewed position, reuses hits and misses during the visit, and backs off for at least a minute if a provider sends HTTP 429. Selected live rounds are checked about every 30 seconds while the page is visible. Ordinary online games can be analysed once they finish.

### Remote analysis

While `chess` is publishing a game, Flagfall shows its live analysis and prefers its saved best move in replay. For positions without active local analysis, Flagfall uses the deepest matching line available. It compares these sources for the championship and any other game Sesse covers:

- [Sesse](https://analysis.sesse.net/), Steinar H. Gunderson's live and archived analysis of selected games. Flagfall checks the players, game history, and position. The Worker relays it at `/sesse` and caches it at the edge for 15 seconds (10 minutes for archive hits).
- Lichess cloud, checking both its one-line and three-line entries, which can differ in depth.
- The [Lichess tablebase](https://lichess.org/api#tag/tablebase). Flagfall checks eligible endgames with up to eight pieces in standard chess and Chess960, and up to six in Atomic and Antichess. Only a proven result takes priority.
- The last lines and saved evaluations from your local engine.
- Stockfish Online at depth 15, requested automatically when nothing else reaches that depth.

An exact tablebase result takes priority on the live board and in replay, even while the engine is publishing. Alternatives can come from a different source, and each line notes its depth and source when they differ. When the publisher is offline, the live position is checked again about every 30 seconds while the page is visible, because Sesse and Lichess keep searching.

## Deploying

### Cloudflare Workers

Needs [Bun](https://bun.sh), a Cloudflare zone, and [Workers Free](https://developers.cloudflare.com/workers/platform/pricing/). Set your hostname in `wrangler.toml` and put a randomly generated token in the `PUBLISH_TOKEN` field of a JSON file outside the repo. Wrangler builds the browser bundle before each deploy.

On Linux or macOS, the token command uses `jq`:

```sh
bunx wrangler@4.172.1 deploy --secrets-file /path/to/worker-secrets.json
export FLAGFALL_PUBLISH_TOKEN="$(jq -er .PUBLISH_TOKEN /path/to/worker-secrets.json)"
uv run --locked python chess_live.py --publish-url https://your-hostname/publish
```

In PowerShell:

```powershell
$secrets = 'C:\path\to\worker-secrets.json'
bunx wrangler@4.172.1 deploy --secrets-file $secrets
$env:FLAGFALL_PUBLISH_TOKEN = (Get-Content -Raw $secrets | ConvertFrom-Json).PUBLISH_TOKEN
uv run --locked python chess_live.py --publish-url https://your-hostname/publish
```

| Variable | Required | What it does |
|---|---|---|
| `PUBLISH_TOKEN` | Hosted Worker | Authenticates the broadcast publisher and the native analysis relay. |
| `FLAGFALL_PUBLISH_TOKEN` | With `--publish-url` | Gives the local process the matching token. |
| `LICHESS_TOKEN` | For authenticated broadcasts | Lichess token with `study:read` scope. The public championship feed works without it. |

### How production runs

- **Local engine:** a long-running Flagfall process follows Lichess, runs Stockfish, and pushes updates over HTTPS. Restart this process after updating the Python publisher. Add `--serve` to open the local viewer too.
- **Hosted viewer:** the Worker serves the browser files. A SQLite-backed Durable Object keeps the latest championship board and analysis and pushes updates over WebSockets. Other Lichess games load directly in each visitor's browser. Private analysis sessions use separate WebSockets to relay positions and results without storing the games in Cloudflare. Idle sockets let both Durable Objects hibernate.
- **When the publisher stops:** after about 75 seconds without an update, each open viewer follows the championship from Lichess and shows [remote analysis](#remote-analysis). While a round is live, the viewer checks its PGN about every 30 seconds when visible and caches tournament metadata for 60 seconds. It also checks for the final PGN if the round ends between polls. Evaluations your engine saved for earlier moves are kept, and the viewer switches back when the publisher returns.

## Feed and engine choices

- Flagfall [pins an official Stockfish development build](scripts/stockfish-release.env). When upstream removes an older development archive, the installer builds the pinned commit on Linux (`git`, `make`, `g++`) and macOS (`git`, `make`, Xcode Command Line Tools). On Windows, pull the newer pin or use a [stable release](https://stockfishchess.org/download/) with `--engine`. Stockfish's [build instructions](https://official-stockfish.github.io/docs/stockfish-wiki/Compiling-from-source.html) cover compiling your own binary.
- Lichess documents [tournament and round PGN streams](https://lichess.org/api#tag/broadcasts/GET/api/stream/broadcast/tour/{broadcastTourId}.pgn). Flagfall uses the moves, clocks, result, player titles and ratings, and opening when they appear in the PGN. It sends the full move history to one native UCI process. On disconnect it backs off and reconnects. On HTTP 429 it waits at least 60 seconds. The public championship stream works without a token. For authenticated access, set `LICHESS_TOKEN` to a Lichess token with `study:read` scope.
- [Chess.com Events](https://www.chess.com/events/2026-fide-chess-world-championship/games) covers the same match. Its [PubAPI](https://www.chess.com/news/view/published-data-api) does not document a live move-by-move endpoint for this over-the-board event.

## What already exists

- [Lichess Broadcasts](https://lichess.org/broadcast/fide-world-chess-championship-2026/qfkdt8mn) and [World Chess](https://worldchess.com/watch/fide-world-chess-championship-2026) already offer live boards and evaluations. Use them if you just want to watch.
- [ChessDada](https://chessdada.com/world-championship-2026.html) uses the Lichess broadcast with Lichess cloud evaluations. The [Lichess external engine reference](https://github.com/lichess-org/external-engine) can connect a native engine to the Lichess analysis board; its API is marked alpha.
- [ChessMenthol](https://github.com/rashidmya/ChessMenthol) can analyse a board with native Stockfish in its desktop app. It reads the board from the screen, so it does not depend on a broadcast API.
- Flagfall combines automatic broadcast following with a pinned, tunable native engine, saved analysis depth, move-by-move review with Lichess-style labels, accuracy, and annotated PGN export, a browser board for any public Lichess broadcast, and terminal output.

## Stack

`uv.lock` pins the Python runtime dependencies: `aiohttp` handles streaming and the localhost server, [`chess` (python-chess)](https://pypi.org/project/chess/) handles PGN and UCI, and `psutil` detects machine resources. Bun bundles [chessops](https://github.com/niklasf/chessops) from `bun.lock` for PGN, variants, and legal moves on the analysis board. The Cloudflare Worker uses one Durable Object for the public feed and a separate object per private analysis session.

## Performance baseline

December 2026 readings from three cold Lighthouse 13.7 runs per deployed page, before the WebSocket and font updates. The runs used Chrome 155 and simulated mobile throttling. The watch page was following Lichess with the publisher offline, and the analysis page was unpaired. These are lab measurements, not field data.

| Page | Performance score | Largest contentful paint | Total blocking time | Layout shift | Transfer |
|---|---:|---:|---:|---:|---:|
| Watch `/` | 75 | 1.98 s | 1,067 ms | 0.049 | 220 KB |
| Analysis `/analysis/` | 90 | 2.12 s | 345 ms | 0 | 184 KB |

The table shows medians. The shared font then accounted for about 83 KB of each load. The site now preloads a roughly 54 KB basic Latin font and loads the extended Latin glyphs when needed. In a separate diagnostic run with Cloudflare's injected scripts blocked in the test browser, median blocking time was 476 ms on Watch and 52 ms on Analysis.

With native Stockfish paired and a 250 ms search limit, a seven-move test of the deployed analysis board took a median 0.55 s from playing a move to seeing its first candidate, compared with 2.71 s on the old polling relay. The relay pushes candidate updates to the browser, and an idle board makes no result polls.

## Development

```sh
uv sync --locked
bun install --frozen-lockfile
bun run build
uv run --locked python -m unittest discover -s tests
```

The [Stockfish release workflow](.github/workflows/stockfish-release.yml) checks for newer official development builds every six hours and can also be run manually from GitHub Actions. It builds and tests Flagfall on each release platform, updates the source pin and all six engine archive checksums on `main`, then publishes the tested binaries and their SHA-256 checksums. The GitHub release and tag use the official Stockfish tag, and every archive includes that tag in its filename. An already published build is skipped.

From a checkout, pull `main`, run `uv run --locked python scripts/install-stockfish.py`, and restart the CLI. To build the binary locally, run the Bun commands above, then `uv run --locked --python 3.13 --group bundle python scripts/build-chess.py`. The executable and archive go in `dist/`.

## License

Flagfall is licensed under [GPL-3.0-or-later](LICENSE). [Stockfish's source](https://github.com/official-stockfish/Stockfish) is available upstream at the [pinned commit](scripts/stockfish-release.env).

Instrument Sans is copyright 2022 The Instrument Sans Project Authors and is provided under the [SIL Open Font License 1.1](web/assets/fonts/OFL.txt).

The broadcast browser includes [chessops](https://github.com/niklasf/chessops/tree/v0.15.2), [@badrap/result](https://github.com/badrap/result), four [Lucide](https://lucide.dev/) icons, and an adaptation of Scalachess's phase divider. See [third-party licenses](web/assets/third-party-licenses.txt).

The board uses the [Maestro](https://github.com/lichess-org/lila/tree/5b44d719ec/public/piece/maestro) pieces by sadsnake1 from Lichess, unmodified, under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). That license allows noncommercial use only, so replace the pieces in `web/assets/pieces/` before any commercial use.

The [Wood 4 board](https://github.com/lichess-org/lila/blob/5b905153c32677034dbb3325ecbd66418a03281e/public/images/board/wood4.jpg) is by the lila authors and pirouetti, under [AGPL-3.0-or-later](web/assets/boards/AGPL-3.0.txt). Flagfall serves a resized WebP version (about 15 KB).
