<p align="center">
  <img src="./brand/hero.svg" alt="Flagfall" width="100%" />
</p>

Follow the biggest chess event of the moment with Stockfish running on your computer, or browse other public Lichess broadcasts and games with free cloud analysis. [Watch live games](https://chess.squeakyfiddlepro.me/) or [analyse your own positions](https://chess.squeakyfiddlepro.me/analysis/).

Both pages work without installing anything. [Run the CLI from a checkout](#run-from-a-checkout) to connect your own Stockfish, save native search checkpoints, or analyse PGNs offline.

## Setup

Running from a checkout is the recommended setup. In the [matched Linux benchmarks](#cli-benchmarks), the checkout cut `--help` startup time by about 40% and short PGN analysis time by 15% compared with the standalone executable. It also lets you pick up Flagfall fixes as soon as they land on `main`.

### Run from a checkout

Requires [uv](https://docs.astral.sh/uv/). A checkout uses [Python 3.15](https://docs.python.org/3.15/whatsnew/3.15.html) from `.python-version`, which uv downloads if needed. Python 3.11 and newer also work: add `--python 3.11` to `uv sync` and `uv run` to choose another version. Run these commands in a Linux or macOS terminal or in Windows PowerShell:

```sh
git clone https://github.com/AaravJuneja/flagfall.git
cd flagfall
uv sync --locked
uv run --locked python scripts/install-stockfish.py
uv run --locked python chess_live.py
```

The installer checks the SHA-256 of the [official Stockfish archive](https://stockfishchess.org/download/) and verifies the UCI handshake before replacing an existing engine. Use a native build of Python for your machine.

| Platform | Supported builds | Install location |
|---|---|---|
| Linux (glibc) | x86-64, ARM64, RISC-V 64 | `.engine/stockfish` |
| macOS | Intel and Apple Silicon | `.engine/stockfish` |
| Windows | x86-64 and ARM64 | `.engine/stockfish.exe` |

Use `--engine` to select a specific executable, for example `--engine "C:\Chess Engines\stockfish.exe"` in PowerShell. Without it, Flagfall looks for the pinned install in `.engine/` and then searches `PATH` for `stockfish` (or `stockfish.exe` on Windows). You can skip the installer if Stockfish is already on `PATH`, for example after `brew install stockfish` on macOS. On Alpine Linux, use your distro's Stockfish package or a custom build. If `uv` is unavailable, you can run `scripts/install-stockfish.py` directly with Python 3.11 or newer to install the engine.

Add `--serve` to view the board, clocks, moves, and analysis at [http://127.0.0.1:8765](http://127.0.0.1:8765) alongside the terminal output. Use `--port` to pick another port.

For local replay, phase accuracy, Lichess browsing, and the interactive analysis board, install [Bun](https://bun.sh) and run `bun install --frozen-lockfile && bun run build` in the repo. The hosted viewer already includes this build.

The hosted viewer's Worker uses the `cf` and Wrangler versions in `bun.lock`. The native CLI uses the Python dependencies in `uv.lock`.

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

### Download `chess`

Use the standalone executable as a fallback if you need to run without a checkout, Python, or uv. It includes the local viewer and unpacks on every launch. The [GitHub releases](https://github.com/AaravJuneja/flagfall/releases/latest) follow Stockfish pin updates, so downloads can lag behind Flagfall fixes on `main`.

| System | Executable |
|---|---|
| Linux x86-64 with glibc 2.35 or newer | [`chess-linux-x64`](https://github.com/AaravJuneja/flagfall/releases/latest/download/chess-linux-x64) |
| Apple Silicon macOS | [`chess-macos-arm64`](https://github.com/AaravJuneja/flagfall/releases/latest/download/chess-macos-arm64) |
| Windows x86-64 | [`chess.exe`](https://github.com/AaravJuneja/flagfall/releases/latest/download/chess.exe) |

Compare the executable's SHA-256 with [`SHA256SUMS`](https://github.com/AaravJuneja/flagfall/releases/latest/download/SHA256SUMS). On Linux and macOS, rename the download to `chess` and run `chmod +x chess`. Move it into a directory on your `PATH`; on Windows, keep the name `chess.exe`. If macOS blocks the first launch of the unnotarized build, see [Apple's Open Anyway instructions](https://support.apple.com/en-us/102445).

Run `chess install-engine`, then use `chess` in place of `uv run --locked python chess_live.py` in the examples below.

The executable installs Stockfish under `$XDG_DATA_HOME/flagfall` (default `~/.local/share/flagfall`) on Linux, `~/Library/Application Support/Flagfall` on macOS, or `%LOCALAPPDATA%\Flagfall` on Windows. It checks there before searching `PATH`; use `--engine` to choose another build.

#### Update an installed binary

Run `chess update` for subsequent releases. It verifies the download against the release checksum, replaces the executable, and installs the new release's pinned engine. Stop running Flagfall sessions first and keep `chess` in a directory you can write to. On Windows, let the replacement finish in the terminal before starting another session. The update keeps your settings and existing checkpoints. The new engine starts its own checkpoints.

## Following a feed

The default command picks the same event as the Watch home page and follows all of it, including new rounds as they begin. Use `--event` with an 8-character Lichess tournament ID to follow another event, or `--round` with an 8-character round ID for one board feed. A game number such as `--round 11` means the 2026 World Championship unless you also pass `--event`. `Ctrl+C` stops the feed.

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

For a Chess960 example, see the [Astra vs. Fable pilot](https://github.com/AaravJuneja/chess960-pilot). It includes six downloadable PGNs, the exact player prompts, and a [replay gallery](https://aaravjuneja.github.io/chess960-pilot/) with Stockfish evaluations for every position.

## Analysis

### Your own positions

Open [the analysis board](https://chess.squeakyfiddlepro.me/analysis/) to play either side from the starting position or load a standard chess FEN. Click or drag pieces. With the board focused, use the arrow keys to move between squares and Enter or Space to select one. Use the move list, the controls under the board, or `←` and `→` outside the board to step back. Play a different move to start a variation. The original continuation stays in the list beside the move where the lines diverge. Click a variation to switch to it, then step forward to pick up its saved continuation. All branches and your viewed position survive a reload in the same tab. Resetting the board or loading a new FEN asks before clearing your moves.

Click **Run engine in this browser** to load Stockfish 19 Lite for standard chess, without installing anything. It downloads about 1.9 MB on first use, uses one thread, and pauses when the tab is hidden. Open **Browser engine settings** to adjust candidate lines, memory, search limits, playing strength, or win, draw and loss estimates. The recommended time and depth limits are both unlimited. Settings are saved in this browser, and starting the engine is opt-in each time. Proven tablebases and matching native analysis take priority.

### Games, review, and solo practice

- **Games and library** opens local and pasted PGNs, including collections with multiple games. It keeps variations, clocks, comments, glyphs and recognized board marks. Add notes, save games under a collection, search by name, export the current game, or download a library PGN. A library export preserves the collection, display name and viewed branch. Import it in another browser and choose **Add these games to library**. Browser memory and storage determine how much you can open and save; keep important PGNs as files.
- **Position and notes** accepts FEN or EPD, typed SAN or UCI moves, and the Lichess variants. **Use starting FEN** supplies a fresh position for the selected rules, including a random Chess960 start. Browser and paired Stockfish search standard chess only. **Download diagram** saves a simple SVG of the current position.
- **Openings and endgames** loads a [CC0 Lichess opening index](https://github.com/lichess-org/chess-openings/tree/48a8c0e733facfdc9a3723fe882e51ec28014074) from Flagfall. It sends the current position to Lichess only when you ask for game counts or tablebase moves.
- **Review and practice** includes a local Stockfish review of the selected line. **Adaptive** scans every position for up to five ranked candidates, then concentrates on the top two at likely errors, strong alternatives, and unstable evaluations. When the played move is outside that pair, Stockfish compares it directly against its first choice. The editable defaults are 0.4 seconds per first-pass search and 2 seconds per recheck search. **Every position at target depth** searches the entire line with up to five candidates at that depth and can take considerably longer. Select a played move to replay the ranked candidates and the rechecked lines. Flagfall requires stable scores from the same position and depth before assigning a confirmed label, and exports confirmed turning points as PGN annotations and variations. A complete pass shows an estimated accuracy score. Practise with mate-in-one, coordinate and endgame drills, positions from your own reviews, the Lichess daily puzzle, or local play against Stockfish.

Imported games, drills, and computer play start with **Keep this game offline** enabled. Local files and positions in that mode do not go to the native relay or remote analysis providers. You can use the browser engine. Requesting a daily puzzle or personal-history import contacts its named provider.

Under **Games and library**, use **Public games and players** to import recent finished public Lichess games, public Lichess studies, or Chess.com monthly PGN archives, or look up FIDE ratings via Lichess. **Offline downloads** saves the Analysis board, local drills, and opening names on this device. Include Stockfish if you also want engine analysis while disconnected. Removing the offline download leaves your saved games in the library.

If your `chess` launcher is configured to publish, run `chess --analysis` and open the private link it prints. Otherwise, set the [publish token](#cloudflare-workers) and give the CLI your Worker's endpoint:

```sh
uv run --locked python chess_live.py --analysis --publish-url https://your-hostname/publish
```

Native Stockfish searches the position you are viewing and shares checkpoints with broadcast analysis. Click a candidate to play its first move. Closing the analysis tab pauses the search. `Ctrl+C` ends the session. Anyone with the private link can use that session while it is running. Eligible endgame FENs are also sent to the Lichess tablebase; a proven result leads the display.

A session can also show what a particular player might do. Add `--predictor COMMAND --predictor-name NAME`, where the command runs your own move-prediction model. A **What would NAME play?** panel then appears under the engine lines. The model starts when you open the panel and stops after 5 minutes without a request. Flagfall does not include a model. The program should:

- Print `{"ready": true}` as one line once it has loaded.
- Read one JSON request per line: `id`, the starting `fen`, and every UCI move since then in `moves`.
- Reply on one line with the same `id`, `moves` as a list of `{"uci", "p"}` with the likeliest first, and `fullHistory`. Without full history, Flagfall ranks the moves and hides the percentages. To show how often each move was played, add `timesPlayed` to each move, plus `pastGames` and a `credit` for the source. Return `{"id", "error"}` if it can't predict a position.
- Skip any request that has been replaced by a newer one, and exit when its input closes.

The board works without an engine session. The standalone `--serve` viewer serves the board locally, while native pairing uses a deployed Worker. Running scratch analysis alongside a broadcast starts a separate Stockfish process; use `--threads` and `--hash` to divide your machine's resources if needed.

### Broadcast analysis

Stockfish searches continuously and shows up to three candidate lines by default. **Best move** shows the full continuation returned by the engine, which can change as the search deepens. Alternative lines show up to ten half-moves. If several boards update, the most recently changed position gets the engine. With a multi-game PGN or round snapshot, continuous mode analyses the last game. `--seconds N` limits each search. A terminal-only PGN or `--once` run then exits when analysis finishes.

Continuous analysis saves the deepest complete set of lines in local SQLite under `$XDG_STATE_HOME/flagfall` (default `~/.local/state/flagfall`). On restart with the same engine build, Flagfall shows saved lines for the same position and move history until Stockfish goes deeper. Each build has its own checkpoints. Checkpoints saved before full continuations were supported still show their original, shorter lines until a deeper search completes.

The Masters explorer shows the most played moves in the current position and adds historical play rates to matching Stockfish lines. Each percentage is the share of games in the [Lichess Masters database](https://lichess.org/api#tag/opening-explorer/GET/masters) that continued with that move. After a confirmed miss, Flagfall skips further requests along that game line and keeps any matches it has already cached. Use `--no-explorer` to skip the lookups. Local `--pgn` analysis works offline and does not query the explorer.

The engine uses all CPU threads available to the process and sets its hash to one eighth of the machine's usable total RAM, within Stockfish's limits. Automatic sizing respects CPU affinity and Linux cgroup v2 limits. Use `--threads`, `--hash`, and `--multipv` to override the defaults, or pass `--syzygy /path/to/tables` for local endgame tablebases.

The Stockfish panel shows the configured thread count and hash size when Watch has a native publisher or the analysis board is paired. These are settings, rather than measurements of CPU or RAM usage.

## Browser viewer

### Board marks

Right-click a square to highlight it, or right-click and drag between squares to draw an arrow. Green is the default. Hold `Ctrl` or `Shift` for red, `Alt` for blue, or combine them for orange. Repeat a mark in the same color to remove it. Left-click the board or press `Esc` to clear all marks. Annotations stay in your browser and clear when the position changes.

### Reviewing a game

Click any move, use the arrows under the board, or press `←` and `→` to step through earlier positions. The outer arrows jump to the start and the latest position. In review, each clock shows that player's last recorded time at or before the viewed position and stays frozen. Flagfall shows the saved best move and evaluation when available, then checks the remote sources described under [Remote analysis](#remote-analysis). **Run free analysis** covers uncached standard positions. **Open in Lichess analysis** opens the shown position on Lichess. A `+N` next to a player is their material lead in pawns.

### Move labels and accuracy

Moves are marked `?!` inaccuracy, `?` mistake, or `??` blunder using [Lichess's open formula](https://github.com/lichess-org/lila/blob/master/modules/tree/src/main/Advice.scala): the drop in the mover's winning chances between the evaluations before and after the move. Once every position in a game has an evaluation, each player's accuracy appears under the moves, computed as on [Lichess](https://lichess.org/page/accuracy). Championship games get evaluations from the local engine as it follows them. A public Lichess game opened by link uses Lichess's computer analysis when the game has one. Other broadcast games only gain labels from cloud results as you step through moves, so their accuracy usually stays hidden. Labels such as Brilliant and Great are Chess.com features without a published formula, so Flagfall leaves them out.

For standard games that start from the usual initial position, open **Accuracy by phase** under the overall scores. Flagfall uses [Scalachess's phase rules](https://github.com/lichess-org/scalachess/blob/master/core/src/main/scala/Divider.scala) to split the game by piece development and remaining material. It uses the same evaluations as the overall score, so opening the breakdown makes no analysis requests.

**Download PGN** saves the whole game with the available evaluations and clocks (`[%eval]` and `[%clk]`), the marks `$6`, `$2`, and `$4` for inaccuracies, mistakes, and blunders, and the recommended move where known.

**Analyse this game** takes the game and the ply you were viewing to Flagfall's Analysis board in the same tab. The event menu offers local PGN import, a device-local watchlist, public Lichess TV games and published broadcast standings where available. **Open on Lichess** takes you to the original game or broadcast. **Add round to calendar** downloads an `.ics` file for a round with a published start time.

### Evaluations and clocks

Positive evaluations favor White. An evaluation of 0.00 means Stockfish rates the position as equal at the displayed depth. In a live broadcast, the side-to-move clock counts down from Lichess's last sample. It freezes if the feed disconnects and resyncs on new clock or move data. The display is an estimate between samples.

### The home event

Watch opens on the biggest event from [Lichess's broadcast list](https://lichess.org/broadcast). It compares events running now with those that finished in the last two weeks and takes the highest Lichess tier. Within a tier, a running event comes first, then a recent world championship, then the newest finish. A finished event opens on its last round, and a live one on the board with the highest combined rating. Watch checks for a bigger event every 10 minutes, but never switches during a live round or while you're looking through a game.

### Other Lichess games

Select the event name above the board to browse Lichess broadcasts, or paste a public Lichess broadcast or game link. Choose a round, then any board in that round. Click the Flagfall wordmark to return to the home event.

Other games use [Lichess cloud evaluations](https://lichess.org/api#tag/analysis/GET/api/cloud-eval) and, when Sesse covers them, the same [remote analysis](#remote-analysis) as the home event. For an uncached standard position, **Run free analysis** requests a depth-15 line, the deepest it allows, from [Stockfish Online](https://stockfish.online/) under its noncommercial terms. The browser shows the full best line the provider returns. No account or billing is needed. Flagfall checks only the viewed position, reuses hits and misses during the visit, and backs off for at least a minute if a provider sends HTTP 429. Visible live rounds stream PGN directly from Lichess. After interruption, Watch keeps the last board while reconnecting and links to the original broadcast. It downloads round PGN snapshots once the round is marked finished. Ordinary online games can be analysed once they finish.

### Remote analysis

While `chess` is publishing a game, Flagfall shows its live analysis and prefers its saved best move in replay. For positions without active local analysis, Flagfall uses the deepest matching line available. It compares these sources for the home event and any other game Sesse covers:

- [Sesse](https://analysis.sesse.net/), Steinar H. Gunderson's live and archived analysis of selected games. Watch opens one WebSocket for the live game and reuses it as moves arrive. The Worker shares one upstream long poll per Sesse feed and stops polling when the last viewer leaves. Flagfall checks the players, history, and exact position before showing a line, and keeps the deepest line received for that position. The `/sesse` endpoint still serves cached snapshots and archive hits.
- Lichess cloud, checking both its one-line and three-line entries, which can differ in depth.
- The [Lichess tablebase](https://lichess.org/api#tag/tablebase). Flagfall checks eligible endgames with up to eight pieces in standard chess and Chess960, and up to six in Atomic and Antichess. Only a proven result takes priority.
- The last lines and saved evaluations from your local engine.
- Stockfish Online at depth 15, requested automatically when nothing else reaches that depth.

An exact tablebase result takes priority on the live board and in replay, even while the engine is publishing. Alternatives can come from a different source, and each line notes its depth and source when they differ. New moves trigger analysis for the new position. Sesse depth updates can refresh the displayed lines independently of the board and other providers.

On Watch, open **Remote analysis sources** below the Stockfish lines to choose which services to query. All four are enabled by default, and your choices are saved in this browser. They apply to live viewing and replay. Native results, evaluations already included in Lichess game exports, and the Lichess game feed stay available. The scratch analysis board still checks eligible tablebases automatically.

### What leaves your computer

| Mode | Data sent |
|---|---|
| `chess --pgn match.pgn` | With no browser or publishing, analysis runs locally. The CLI reads your PGN, runs Stockfish, and keeps continuous search checkpoints in local SQLite. |
| Following or browsing games | The CLI or browser requests broadcasts and public games from Lichess by ID. The CLI's Masters explorer sends the current FEN and legal move count unless disabled; local PGN runs skip it. If set, `LICHESS_TOKEN` authenticates the CLI's Lichess feed requests. |
| Watch evaluations | When enabled and applicable, the browser sends the viewed FEN to Lichess cloud, Lichess tablebases, and Stockfish Online. For Sesse it requests reports through the hosted Worker, including the viewed FEN and ply for archive lookups. The localhost viewer can also make browser requests to providers. |
| Browser Stockfish | The engine files download from Flagfall and the search runs in the browser. The existing lookup still sends eligible endgame FENs to Lichess tablebases. |
| Hosted publishing with `--publish-url` | The CLI sends game snapshots to the Worker, including moves, player information, clocks, and engine lines when available. The latest snapshot is stored in Cloudflare and is public through Watch. This also applies to local PGNs if you explicitly publish them. |
| Private browser pairing | The browser sends the starting FEN, moves on the viewed branch, and a revision ID to the Cloudflare relay. The engine sends lines, its configured threads and hash size, and, if you set up a move predictor, its name and guesses. The relay passes messages in memory without saving a game history. The analysis board also sends eligible endgame FENs to Lichess tablebases, even when unpaired. Other branches stay in that browser tab. |
| Install and update | `install-engine` fetches the pinned engine from official Stockfish releases or source. `chess update` requests release information, checksums, and the executable from GitHub. Neither sends your games or checkpoints. |

The public publisher also shares its configured engine threads and hash size with Watch. Keep private pairing links to yourself because they grant access to the live session.

## Deploying

### Cloudflare Workers

Needs [Bun](https://bun.sh), a Cloudflare zone, and [Workers Free](https://developers.cloudflare.com/workers/platform/pricing/). Set your hostname in `cloudflare.config.ts` and put a randomly generated token in the `PUBLISH_TOKEN` field of a JSON file outside the repo. Wrangler builds the browser bundle before each deploy.

On Linux or macOS, the token command uses `jq`:

```sh
bun run deploy --secrets-file /path/to/worker-secrets.json
export FLAGFALL_PUBLISH_TOKEN="$(jq -er .PUBLISH_TOKEN /path/to/worker-secrets.json)"
uv run --locked python chess_live.py --publish-url https://your-hostname/publish
```

In PowerShell:

```powershell
$secrets = 'C:\path\to\worker-secrets.json'
bun run deploy --secrets-file $secrets
$env:FLAGFALL_PUBLISH_TOKEN = (Get-Content -Raw $secrets | ConvertFrom-Json).PUBLISH_TOKEN
uv run --locked python chess_live.py --publish-url https://your-hostname/publish
```

| Variable | Required | What it does |
|---|---|---|
| `PUBLISH_TOKEN` | Hosted Worker | Authenticates the broadcast publisher and the native analysis relay. |
| `FLAGFALL_PUBLISH_TOKEN` | With `--publish-url` | Gives the local process the matching token. |
| `LICHESS_TOKEN` | For authenticated broadcasts | Lichess token with `study:read` scope. Optional while Lichess allows anonymous streaming. |

### How production runs

- **Local engine:** a long-running Flagfall process follows Lichess, runs Stockfish, and pushes updates over HTTPS. Restart this process after updating the Python publisher. Add `--serve` to open the local viewer too.
- **Hosted viewer:** the Worker serves the browser files. A SQLite-backed Durable Object keeps the latest native game snapshot and pushes updates over WebSockets. Private analysis sessions use separate WebSockets without storing the games in Cloudflare. A third Durable Object class relays Sesse's live reports without storing history.
- **Home event:** Watch streams the board directly from Lichess. A connected `chess` publisher supplies matching analysis and saved evaluations. Watch uses [remote analysis](#remote-analysis) when the publisher is behind or offline. Tournament metadata is cached for 60 seconds. Watch retries interruptions signed out, keeps the last position available for replay, and offers the official broadcast if Lichess keeps refusing the stream. It fetches the final PGN if needed after the round finishes. Explicitly published games from other events and one-off PGNs can still be shown on Watch.

## Feed and engine choices

- Flagfall [pins an official Stockfish development build](scripts/stockfish-release.env). When upstream removes an older development archive, the installer builds the pinned commit on Linux (`git`, `make`, `g++`) and macOS (`git`, `make`, Xcode Command Line Tools). On Windows, pull the newer pin or use a [stable release](https://stockfishchess.org/download/) with `--engine`. Stockfish's [build instructions](https://official-stockfish.github.io/docs/stockfish-wiki/Compiling-from-source.html) cover compiling your own binary.
- Lichess documents [tournament and round PGN streams](https://lichess.org/api#tag/broadcasts/GET/api/stream/broadcast/tour/{broadcastTourId}.pgn). Flagfall uses the moves, clocks, result, player titles and ratings, and opening when they appear in the PGN. It sends the full move history to one native UCI process. On disconnect it backs off and reconnects. On HTTP 429 it waits at least 60 seconds. While Lichess still allows anonymous broadcasts, no token is needed. For authenticated CLI access, set `LICHESS_TOKEN` to a Lichess token with `study:read` scope.
- [Chess.com Events](https://www.chess.com/events/2026-fide-chess-world-championship/games) covers the same match. Its [PubAPI](https://www.chess.com/news/view/published-data-api) does not document a live move-by-move endpoint for this over-the-board event.

## What already exists

- [Lichess Broadcasts](https://lichess.org/broadcast/fide-world-chess-championship-2026/qfkdt8mn) and [World Chess](https://worldchess.com/watch/fide-world-chess-championship-2026) already offer live boards and evaluations. Use them if you just want to watch.
- [ChessDada](https://chessdada.com/world-championship-2026.html) uses the Lichess broadcast with Lichess cloud evaluations. The [Lichess external engine reference](https://github.com/lichess-org/external-engine) can connect a native engine to the Lichess analysis board; its API is marked alpha.
- [ChessMenthol](https://github.com/rashidmya/ChessMenthol) can analyse a board with native Stockfish in its desktop app. It reads the board from the screen, so it does not depend on a broadcast API.
- Flagfall combines automatic broadcast following with a pinned, tunable native engine, saved analysis depth, move-by-move review with Lichess-style labels, accuracy, and annotated PGN export, a browser board for any public Lichess broadcast, and terminal output.

## Stack

`uv.lock` pins the Python runtime dependencies: `aiohttp` handles streaming and the localhost server, [`chess` (python-chess)](https://pypi.org/project/chess/) handles PGN and UCI, and `psutil` detects machine resources. Bun bundles [chessops](https://github.com/niklasf/chessops) from `bun.lock` for PGN, variants, and legal moves on the analysis board. The Cloudflare Worker uses one Durable Object for the public native feed, one per private analysis session, and one per live Sesse feed.

For written chess recaps in OpenCode, use [`@gotham-chess`](.opencode/skills/gotham-chess/SKILL.md). The project skill includes examples, source references and a PGN position probe backed by python-chess and optional native Stockfish.

## Performance

See the [full performance and release audit](AUDIT.md) for the latest controlled comparison, live feed checks, and the remaining production measurements.

In a controlled mobile replay benchmark, stepping through a 1,200-ply PGN dropped from 120.7 ms to 10.7 ms per move after Analysis stopped rebuilding the move list. Playing a move at the end of a 1,200-ply game dropped from 200 ms to 26 ms.

On a cold load over simulated slow mobile, Watch's board is ready in 1.76 s, down from 2.68 s, and Analysis shows its pieces in 1.47 s, down from 1.95 s. Watch's layout shift fell from 0.583 to 0.049. Neither page requests Stockfish at startup. These are local measurements against [`97a286c`](https://github.com/AaravJuneja/flagfall/commit/97a286c), separate from the hosted Lighthouse results below.

### Historical hosted Lighthouse benchmark

Three cold Lighthouse 13.7 runs per page on [the December 2026 deployment](https://github.com/AaravJuneja/flagfall/commit/7019398), using Chrome 155 with simulated slow 4G and 4× CPU slowdown. Watch loaded the finished championship Game 12 from Lichess with the publisher offline. Analysis opened unpaired. These are lab medians.

| Page | Performance score | Largest contentful paint | Total blocking time | Layout shift | Transfer |
|---|---:|---:|---:|---:|---:|
| Watch `/` | 98 | 1.84 s | 105 ms | 0.049 | 192 KB |
| Analysis `/analysis/` | 98 | 2.03 s | 67 ms | 0 | 158 KB |

Before the WebSocket and font changes, the medians were 75 and 90 for the performance score and 220 KB and 184 KB for transfer. The basic Latin font now transfers about 54 KB, down from 83 KB. Cloudflare's injected challenge script was still the longest attributed task in each new trace. Lighthouse also measured higher host CPU performance in the new runs, which limits direct timing comparisons with the old audit.

With native Stockfish paired and a 250 ms search limit, the first candidate appeared a median 0.56 s after playing a move (0.54 to 0.57 s across 21 opening moves in three sessions). The WebSocket relay sent no application messages and made no HTTP result requests during a 16-second idle sample. The old polling relay took a median 2.71 s in an earlier seven-move test with the same search limit.

### CLI benchmarks

December 2026 Linux x86-64 measurements on a Ryzen 5 4600H. The table shows median wall times across 20 launches for `--help` and 15 for offline PGN analysis per configuration. The offline command used the same pinned Stockfish executable with `--seconds .25 --threads 1 --hash 24 --multipv 3`.

| Launch method | `--help` | Short PGN analysis |
|---|---:|---:|
| Checkout, across tested Python versions and launch methods | 261 to 317 ms | 992 to 1,031 ms |
| Standalone executable | 448 ms | 1,188 ms |

On the same Python version, the checkout cut wall time by about 40% for `--help` and 15% for short PGN analysis. The [single-file executable unpacks at startup](https://pyinstaller.org/en/stable/advanced-topics.html#the-bootstrap-process-in-detail). Both installs hand the search to the same native Stockfish process, so the checkout's main performance advantage is shorter startup.

Python 3.15 cut parsing and snapshot time for championship Game 12 by about 14% versus 3.11, saving 0.4 ms per game in the in-process test. It did not improve short-command wall time, so Python 3.11 remains the minimum. [Python 3.16 is still in alpha](https://peps.python.org/pep-0826/#schedule).

## Development

```sh
uv sync --locked
bun install --frozen-lockfile
bun run check
```

`bun run check` lints the code and workflows, builds the browser files, runs the Python and browser tests, and does a trial Worker build without deploying. The browser tests in `tests/browser.test.js` need Chrome, Chromium, Edge, or Brave. They open Watch and Analysis against the local viewer with every other host blocked. [CI](.github/workflows/ci.yml) runs the same command on every push to `main` and every pull request, and repeats the Python tests on Python 3.11.

The [Stockfish release workflow](.github/workflows/stockfish-release.yml) checks for newer official development builds every six hours and can also be run manually from GitHub Actions. It builds and tests Flagfall on each release platform, updates the source pin and all six engine archive checksums on `main`, then publishes the tested executables and SHA-256 checksums. The release title and tag use the official Stockfish tag. The workflow skips published tags; use the manual **Test the current pin without publishing** option to test a release build again.

New release builds get GitHub build attestations for each executable. Verify a download with `gh attestation verify <download> --repo AaravJuneja/flagfall`. The attestation links the bytes to the Actions run and its starting commit; the release tag also includes the Stockfish pin used by that run.

The [Dependencies workflow](.github/workflows/dependencies.yml) runs every Monday and on demand. It updates Bun, the npm packages, and the Python packages to their latest stable releases, runs `bun run check`, and commits the result to `main` only if everything passes. It then checks both lockfiles for known vulnerabilities and fails if any remain. Packages wait three days after release before they are eligible. Dependabot opens one grouped pull request for GitHub Actions updates. The live site changes only when you deploy.

From a checkout, pull `main`, run `uv run --locked python scripts/install-stockfish.py`, and restart the CLI. To build the binary locally, run the Bun commands above, then `uv run --locked --group bundle python scripts/build-chess.py`. The executable and archive go in `dist/`. The release workflow bundles the Python version in `.python-version`.

## License

Flagfall is licensed under [GPL-3.0-or-later](LICENSE). [Stockfish's source](https://github.com/official-stockfish/Stockfish) is available upstream at the [pinned commit](scripts/stockfish-release.env).

Notices for the standalone executables are in [`LICENSES.zip`](https://github.com/AaravJuneja/flagfall/releases/latest/download/LICENSES.zip).

Instrument Sans is copyright 2022 The Instrument Sans Project Authors and is provided under the [SIL Open Font License 1.1](web/assets/fonts/OFL.txt).

Literata is copyright 2017 The Literata Project Authors and is provided under the [SIL Open Font License 1.1](web/assets/fonts/Literata-OFL.txt). The Latin and Latin Extended semibold WOFF2 files come from [Fontsource 5.3.1](https://www.npmjs.com/package/@fontsource/literata/v/5.3.1). Both typefaces are served locally and included in offline Analysis downloads.

The broadcast browser includes [chessops](https://github.com/niklasf/chessops/tree/v0.15.2), [@badrap/result](https://github.com/badrap/result), two [Lucide](https://lucide.dev/) icons, and an adaptation of Scalachess's phase divider. See [third-party licenses](web/assets/third-party-licenses.txt).

Browser analysis uses the unmodified single-threaded Lite build of [Stockfish.js 19.0.2](https://github.com/nmrugg/stockfish.js/tree/v19.0.2), under GPL-3.0.

The board uses the [Maestro](https://github.com/lichess-org/lila/tree/5b44d719ec/public/piece/maestro) pieces by sadsnake1 from Lichess, unmodified, under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). That license allows noncommercial use only, so replace the pieces in `web/assets/pieces/` before any commercial use.

The [Wood 4 board](https://github.com/lichess-org/lila/blob/5b905153c32677034dbb3325ecbd66418a03281e/public/images/board/wood4.jpg) is by the lila authors and pirouetti, under [AGPL-3.0-or-later](web/assets/boards/AGPL-3.0.txt). Flagfall serves a resized WebP version (about 15 KB).
