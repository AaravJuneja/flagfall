# Flagfall performance and release audit

Updated January 2, 2027. This report separates current local measurements, external feed checks, and historical hosted and CLI benchmarks. The [README](README.md) describes current behavior and setup.

## Before and after

Each row compares two builds under the same conditions. The linked section gives the method and limits. The rows come from different tests, so compare within a row only.

| Area | Before | After | Status |
|---|---:|---:|---|
| [Watch board ready](#cold-board-load), slow mobile | 2.68 s | 1.76 s | Live |
| Watch layout shift, slow mobile | 0.583 | 0.049 | Live |
| [Analysis pieces visible](#cold-board-load), slow mobile | 1.95 s | 1.47 s | Live |
| [Playing a move in a 1,200-ply game](#playing-moves-in-a-long-game) | 200.2 ms | 26.0 ms | Live |
| [Stepping through a 1,200-ply game](#long-pgn-replay) | 120.7 ms | 10.7 ms | Live |
| [Home event](#home-event) | Always the 2026 World Championship | Biggest current or recent event | Live |
| [Predicted moves for a player](#predicted-moves) | None | Private panel, about 0.7 s per new move | Live |
| [Game Review, 51 positions](#parallel-game-review) | 73.6 s | 14.0 s | In testing |
| [Browser engine speed](#browser-engine-threads) | 182,000 nodes/s | 1,138,000 nodes/s | In testing |

"In testing" means the code is written but not deployed. Its accuracy check is unfinished, and the timings come from a busy laptop.

## January 2027 update

### Parallel Game Review

Game Review used one engine and searched from the first move to the last. The new version runs several single-threaded engines at once. Each takes eight positions, starts from the latest, and keeps its hash, so earlier positions can reuse what it found later in the game. This follows the idea of [backwards analysis](https://backscattering.de/chess/backwards-analysis).

One run per build reviewed the same 51-position game at the shipping defaults of 0.4 seconds per position and 2 seconds per recheck search. The Ryzen 5 4600H was also running other work.

| Build | First pass | Full review | Rechecks confirmed |
|---|---:|---:|---:|
| One engine | 21.4 s | 73.6 s | 10 of 14 |
| Six engines | 7.7 s | 14.0 s | 13 of 13 |

Both builds flagged `23.Qg4` as the only blunder. Some smaller labels differed. One run on a busy machine does not establish a typical speedup.

Search order was compared separately at a fixed 200,000 nodes per position, five candidates, and a 16 MiB hash. The reference was native Stockfish 19 at 2.5 million nodes per position. Four World Championship games gave 275 comparable positions after the first eight half-moves.

| Search order | Win-chance error (RMSE) | Mean depth | Labels matching the reference |
|---|---:|---:|---:|
| Each position alone | 1.39 points | 12.99 | 99.3% |
| First move to last | 1.23 points | 13.85 | 99.3% |
| Last move to first | 1.01 points | 13.93 | 99.6% |

The reference found no moves that lost 5 points or more in these four games, so this result says nothing about finding mistakes. Still to run: the exact chunked order the new build uses, and 10 rated games in which Lichess marked 36 blunders.

### Browser engine threads

Analysis can use the multithreaded [Stockfish.js 19.0.2](https://github.com/nmrugg/stockfish.js/tree/v19.0.2) Lite build on a cross-origin isolated page, and falls back to one thread elsewhere. Four positions were searched for 3 seconds each with three candidates, over three rounds, at a load average of about 18.

| Threads | Mean depth | Nodes per second |
|---:|---:|---:|
| 1 | 17.3 | 182,061 |
| 2 | 18.4 | 527,982 |
| 4 | 18.9 | 929,348 |
| 6 | 18.7 | 1,137,964 |
| 10 | 18.1 | 1,651,907 |

More threads always searched more nodes, but depth peaked at four to six, so the default is half of the logical cores. Hash size grew with the thread count, from 32 to 256 MiB. The one-thread row used a local build of the same source instead of the shipped file. Depth is a weak measure of multithreaded strength, and an idle machine may give a different order. A custom relaxed-SIMD build was 8% faster in the same test and was dropped.

### Home event

Watch used to open on the 2026 World Championship, even after it ended. It now picks the highest-tier Lichess event that is running or finished in the last 14 days. Live checks opened the World Blitz final, and opened a 14-board round in progress on its top-rated board without jumping between boards. Six ranking cases and a CLI regression test pass.

### Predicted moves

A paired Analysis session can show moves from a prediction model on the user's own machine. The test used the live site, native Stockfish with four threads and 256 MiB hash, and the real model.

| Measure | Result |
|---|---:|
| First prediction, including loading the model | 23.3 s |
| Each new position, eight moves | 0.68 to 0.73 s |
| The same steps against a local relay | 0.26 to 0.32 s |

Stepping quickly through six moves returned only the last position's prediction. Positions without earlier moves showed a ranking without percentages, and a finished game showed none. Stopping the CLI left no model processes behind. Visitors without a paired session do not see the panel. These figures measure speed; the model's accuracy belongs to its own project.

### Exact-depth review

Searching every position to a fixed depth remains optional because of its cost. On the [Fischer vs. Spassky fixture](#local-adaptive-game-review) with five candidates, depth 30 took 12,766.5 seconds (3 h 33 min) and confirmed 81 of 99 rechecks. Depth 31 took 17,987.5 seconds (5 h) and confirmed 79 of 99. The browser exited during depth 32, so depths 32 to 40 are unmeasured.

## December 2026 browser audit

Flagfall now keeps the existing Analysis move buttons when stepping within a line. Only the selected move and its tab stop change. Playing a move or switching branches rebuilds the list from the point where the line changes and keeps the earlier rows. Before the fix, every replay step rebuilt the entire list and forced the browser to lay it out again.

### Long PGN replay

The test loaded a synthetic 1,200-ply PGN with alternating legal knight moves and replayed 30 consecutive positions after five warm-up steps. Each step measures the synchronous click handler and resulting layout, without waiting for paint or any engine. Chromium 155 on the same Ryzen 5 4600H Linux host used a 412 × 823 mobile viewport, DPR 1.75 and 4× CPU slowdown. Three runs per build alternated order. The comparison isolates the replay fix within the study build because `7b74f9d` did not support browser PGN import.

| Build | Median of run medians | Run median range | Slowest observed step |
|---|---:|---:|---:|
| Study build before move-list reuse | 120.7 ms | 120.2 to 133.1 ms | 294.9 ms |
| Current build | 10.7 ms | 10.1 to 10.9 ms | 13.1 ms |

That is an **11.3× speedup** in this long-game workload. A first load still builds the whole move list.

### Playing moves in a long game

The test opened a 1,200-ply PGN on Analysis, went to the end, and played nine moves. Each time covers the synchronous handler and resulting layout with 4× CPU slowdown and a 412 × 823 viewport. Values are medians of seven run medians, with their range. The harness retried three samples taken while other work was competing for the CPU.

| Action | [`97a286c`](https://github.com/AaravJuneja/flagfall/commit/97a286c) | This update |
|---|---:|---:|
| Play a move | 200.2 ms (182.7 to 329.5 ms) | 26.0 ms (16.1 to 70.8 ms) |
| Step one move | 17.2 ms (13.4 to 32.4 ms) | 15.8 ms (11.2 to 29.2 ms) |

Stepping, flipping the board, selecting a square, and opening the game had overlapping ranges, so this update claims no change there. Watch uses the same move-list styles. Switching between the old and new styles within one page over 1,200 Watch steps gave medians of 14.8 and 14.6 ms.

Six random-play sessions compared the updated list with a freshly built one 216 times, including variations and Black-to-move starts, and all matched. An annotated game with nested variations rendered pixel-identically at 1280 and 390 px. In one earlier batch, all five Analysis interaction runs on this update failed because the test could not find the Open PGN button. The next nine runs passed with the same files, and the cause was not found.

### Cold board load

Seven fresh headless Chromium 161 contexts per page and build compared [`97a286c`](https://github.com/AaravJuneja/flagfall/commit/97a286c) with this update. The Linux kernel shaped a local HTTP/2 server to 150 ms round trips and 1,638 kbit/s, and the server sent responses in the browser's requested priority order. The mobile runs used a 412 × 823 viewport and 4× CPU slowdown. The harness was set to discard any sample taken while other work was competing for the CPU; none in this run met that threshold. Watch received a finished championship game through local fixtures. The round link opened one broadcast round directly. Board ready means pieces, and on Watch the move buttons, are in the DOM; for Analysis, pieces visible also requires their images to have loaded.

| Mobile page | Measure | `97a286c` | This update |
|---|---|---:|---:|
| Watch | Board ready | 2.68 s (2.41 to 2.92 s) | 1.76 s (1.65 to 2.14 s) |
| Watch | LCP | 1.49 s | 1.48 s |
| Watch | Layout shift | 0.583 | 0.049 |
| Watch round link | Board ready | 2.96 s (2.88 to 3.12 s) | 2.68 s (2.45 to 4.02 s) |
| Watch round link | LCP | 1.50 s | 1.52 s |
| Watch round link | Layout shift | 0.138 | 0.054 |
| Analysis | Board ready | 1.70 s (1.56 to 1.71 s) | 1.45 s (1.41 to 1.99 s) |
| Analysis | Pieces visible | 1.95 s (1.82 to 1.97 s) | 1.47 s (1.46 to 1.99 s) |
| Analysis | LCP | 1.53 s | 1.45 s |

At 1440 × 900 with the same network and CPU slowdown, three runs per build moved Watch's median board-ready time from 2.29 to 1.69 s and its layout shift from 0.234 to 0.084. The round link went from 2.96 to 2.56 s and from 0.179 to 0.078.

The browser now requests the shared scripts, the board texture, and the Analysis pieces alongside the page instead of discovering them one file at a time. Watch reserves space for the player rows before a game arrives. Transfer stayed within 0.3 KB per page. Preloading the scripts without the board texture slowed Watch's LCP by about 0.25 s, so the texture is preloaded too. Preloading the display font or raising the texture's priority delayed the board, so neither shipped. These are local results and exclude Cloudflare, Lichess, and public network latency.

### Earlier study build cold load

Five fresh Chromium 155 browser contexts per page and build used the same mobile emulation and CPU slowdown. The local static server supplied gzip-compressed response bodies where applicable; the browser simulated 150 ms latency and 1,638 kbps down. Watch received a finished Game 13 snapshot over a mocked native WebSocket. Analysis opened unpaired and empty. Watch board-ready means pieces and move buttons are in the DOM; Analysis board-ready means pieces are in the DOM. Encoded bytes count local resource response bodies and omit headers and WebSocket frames. The cold test did not yield usable paint timing, so it is not a Lighthouse comparison.

| Page | Build | Board-ready median (range) | Encoded body bytes | Requests |
|---|---|---:|---:|---:|
| Watch | [`7b74f9d`](https://github.com/AaravJuneja/flagfall/commit/7b74f9d) | 1.146 s (1.138 to 1.174 s) | 116,735 | 19 |
| Watch | Study build | 1.253 s (1.236 to 1.258 s) | 142,353 | 22 |
| Analysis | `7b74f9d` | 0.759 s (0.745 to 0.763 s) | 113,697 | 20 |
| Analysis | Study build | 1.125 s (1.102 to 1.137 s) | 164,042 | 23 |

The study build loaded more UI code and a local display font. Watch was 107 ms slower on this fixture and Analysis was 366 ms slower. Both made **zero requests for Stockfish assets** in all cold runs. Stockfish.js 19.0.2 Lite costs another **1,874,331 bytes** before compression when explicitly started or included in offline downloads. Live move and depth delay over public networks is unmeasured.

### Local Adaptive Game Review

The fixture was [Fischer vs. Spassky, 1992 Game 1](https://classicchess.com/events/fischer-spassky-1992/games), played through `50.Qe5` (99 half-moves and 100 positions including the start). The local tests used headless Brave Chromium 159 on a Ryzen 5 4600H with single-threaded Stockfish.js 19.0.2 Lite and 16 MiB hash. For the controlled comparison below, both builds used a 0.2-second five-line scan and a 1-second budget per recheck search. The shipping defaults are now 0.4 seconds and 2 seconds respectively. A direct two-move comparison may need its own search. The [Stockfish MultiPV documentation](https://official-stockfish.github.io/docs/stockfish-wiki/Useful-data.html#elo-cost-of-using-multipv) describes the tradeoff between depth and breadth at a fixed time budget.

| Recheck search | Full first pass | Full review | Confirmed | Rechecked, unconfirmed |
|---|---:|---:|---:|---:|
| Five lines (control) | 20.30 s | 47.33 s | 17 | 3 |
| Two focused lines | 20.30 s | 46.33 s | 16 | 1 |

The focused search reached a higher completed depth at 15 of the 16 positions rechecked by both runs, with a median paired gain of 2.5 plies. The first pass publishes results as positions complete; the first played-move result can appear before the full scan. The time budget makes the set of rechecked positions vary between runs. This single-game comparison measures achieved depth and runtime. Move-label accuracy and comparisons with Lumichess need separate benchmarks.

A separate main-thread CPU profile of the same game used 50 ms scans and 250 ms rechecks. Deferring continuation formatting until a line is used reduced sampled line validation and notation work from 194 ms to 137 ms. The profiles covered 123 and 121 searches respectively; both reviews took about 11.1 seconds. Stockfish search time remained the main cost.

Browser smoke tests verified five playable candidates, a queen blunder with a same-depth comparison, a forced move, cancellation with first-pass results retained, and PGN export and reimport with the original annotations, nested variation, clock, and ending intact. Both 320 px and 1440 px layouts fit without horizontal overflow.

### Watch continuity

- **Anonymous first:** Watch retries metadata and round streams without a login. A first refusal is retried; repeated authorization refusals slow the retries and direct viewers to the official broadcast. On interruption, the last position and replay remain available. Watch does not poll live-round PGN exports. It requests a final snapshot after the round is marked finished.
- **Real stream checks:** The ongoing Penang Heritage City International Chess Open round returned HTTP `200` anonymously and delivered a PGN with 93 half-moves and 93 clock annotations. A separate browser test with a verified `study:read` token returned HTTP `200` and delivered clock-annotated PGN for the same round. These checks do not establish sustained availability, rate limits, or published-feed latency. No viewer sign-in is required by Flagfall.
- **Signed-out alternatives:** The [documented Lichess embed](https://lichess.org/developers#embed-broadcast) returned HTTP `200` to a direct request, but the embedded headless-browser attempt encountered an anti-bot challenge. The official page remains the first link-out. [The Week in Chess PGN](https://theweekinchess.com/chessnews/events/world-chess-championship-2026) imported all 13 championship games without parse errors or clock annotations. It is a replay fallback.
- **Finished events:** Lichess can point a finished event's default round back to Game 1, so the home page showed Round 1 as the latest championship game. Watch now opens the last round once every round is finished. A local build using live Lichess data showed Round 13 and its final position. If the native relay is offline, its saved championship game holds the board until Lichess answers.
- **Regression tests:** Local Chromium fixtures verified recovery after a metadata or stream failure, repeated denials, no live export, calendar download, replay and handoff, offline Stockfish, and matching native and tablebase priority. Both text and chunked input parsed 1,200 annotated games totaling 2,971,293 bytes.

## Earlier controlled browser audit

The comparison used three cold Chrome 155 runs per page and build, on the same Ryzen 5 4600H Linux machine. Runs alternated the checkout of [`7952efc`](https://github.com/AaravJuneja/flagfall/commit/7952efc) and the candidate. Both used a 412 × 823 mobile viewport, DPR 1.75, 4× CPU slowdown, and a local server with 150 ms emulated latency and 1,638 kbps download throughput. Both builds received the same finished Game 13 PGN and offline publisher status through local fixtures. Analysis opened unpaired. Cloudflare and the public internet were outside this benchmark.

The Watch board-ready time is when the first game position and its last-move label reach the DOM. Analysis board-ready time is when the board first has pieces. Blocking sums the portions of long tasks over 50 ms during the observed load window. Transfer is the compressed resource body total. Values are medians of three runs per cell.

| Page | Build | Board ready | LCP | Blocking | Layout shift | Transfer |
|---|---|---:|---:|---:|---:|---:|
| Watch | `7952efc` | 1.57 s | 1.02 s | 51 ms | 0.048 | 139.2 KB |
| Watch | Candidate | 1.44 s | 0.97 s | 58 ms | 0.048 | 142.4 KB |
| Analysis | `7952efc` | 0.730 s | 0.832 s | 0 ms | 0 | 113.6 KB |
| Analysis | Candidate | 0.728 s | 0.828 s | 0 ms | 0 | 113.7 KB |

Watch's median board-ready time was 130 ms earlier, with 3.2 KB more transfer and 7 ms more blocking. The baseline board-ready range was 1.45 to 1.61 s; the candidate's three runs rounded to 1.44 s. Analysis's differences were small. These local results do not measure the effect of real Lichess, Sesse, or Cloudflare latency.

### Live updates and requests in the earlier build

- **Moves:** Watch used Lichess's round PGN stream directly. Controlled Chromium verification covered chunked PGN, updates before the native relay connected, replay, exact native analysis, stale snapshot rejection, and a final result without a new move. The earlier build used periodic snapshots during reconnect; the current Watch behavior is described above.
- **Sesse:** Browsers now use one WebSocket for the selected live game across consecutive moves. This removes the preliminary browser-side `/sesse/live` HTTP long polls, which could renew about 200 times per viewer-hour in a quiet session at an 18-second timeout. That count is a model of the preliminary design, not production traffic. A local Worker received a live Sesse report and answered the WebSocket heartbeat. In a controlled two-viewer test, both viewers shared one upstream request at a time, node-only changes produced no downstream analysis frame, a depth change reached both, and closing the last viewer cancelled upstream work. An exact live report already in hand can also satisfy the Sesse lookup for that position.
- **Provider priority:** The browser checks the starting position, move history, and current position before using a Sesse report. A verified tablebase remains authoritative, and matching live native Stockfish analysis takes precedence over remote engine lines. Replay and unavailable live feeds still use the cached Sesse snapshot and archives.

### Hosted connection and quota

- A fresh check from the affected connection reproduced a stall on the deployed cached Watch JavaScript. The Paris IPv4 cache hit stopped at 47,861 of 56,030 bytes before an 8-second deadline; the Paris IPv6 download completed in 1.22 s. At the same time `www.cloudflare.com` served from Delhi in 41 to 42 ms. These are individual path checks, rather than a visitor-wide estimate. Earlier home and hotspot traces both crossed Airtel on their way to Cloudflare Paris. The failing segment and responsible network are unknown.
- Gnomon reports Worker requests and errors. The missing measurements for this change are account-wide Durable Object requests and active duration, plus the `SesseLive` namespace's requests, duration, and upstream subrequests. [Cloudflare exposes Durable Object metrics via GraphQL](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/). The [Free plan](https://developers.cloudflare.com/durable-objects/platform/pricing/) allows 100,000 Durable Object requests and 13,000 GB-s of active duration per day; Worker invocation counts are a separate metric. There is no production duration or request-volume result for this candidate. End-to-end move and depth latency should be measured from a browser when the connection is stable.
- The publisher sends a heartbeat about every 10 seconds when idle, caps failure backoff at 15 seconds, and distinguishes connection, response, and total timeouts. Slow responses include Cloudflare Ray and Worker storage timing when available.

## Historical hosted Lighthouse baseline

Three cold Chrome 155 runs per page on deployment [`7019398`](https://github.com/AaravJuneja/flagfall/commit/7019398), Lighthouse 13.7, 412 × 823 at DPR 1.75, simulated slow 4G and 4× CPU slowdown. Watch loaded the finished championship Game 12 with the publisher offline. Analysis opened unpaired. Cloudflare scripts were included.

| Page | Performance score (range) | FCP | LCP | Total blocking time | Layout shift | Transfer | Requests |
|---|---:|---:|---:|---:|---:|---:|---:|
| Watch | 98 (96 to 99) | 1.43 s | 1.84 s | 105 ms | 0.049 | 192 KB | 33 |
| Analysis | 98 (94 to 99) | 1.42 s | 2.03 s | 67 ms | 0 | 158 KB | 26 |

The earlier medians were 75 and 90, with transfers of 220 KB and 184 KB. The basic Latin font decreased from about 83 KB to about 54 KB. Cloudflare's injected challenge script was still the longest attributed task. The repeat runs also had higher measured host CPU performance, which limits the timing comparison.

### Native analysis delivery

Median **558 ms** from move to first candidate across 21 opening moves in three paired sessions (538 to 569 ms). Stockfish ran with two threads, 24 MiB hash, and a 250 ms search limit. The browser used 4× CPU throttling on an unshaped network. The older polling relay took a median 2.71 s in an earlier seven-move test. In a 16-second idle sample the new relay made zero HTTP result requests and exchanged zero application WebSocket frames. Account-wide Durable Object usage was outside that benchmark.

## CLI benchmarks

Historical Linux x86-64 results on a Ryzen 5 4600H, one CPU for each launch, with interleaved runs after warm-up. The offline command used a clocked 20-ply PGN, the same native Stockfish executable, one thread, 24 MiB hash, MultiPV 3, and a 250 ms search limit.

| Launch method | `--help` (20 launches) | Short PGN analysis (15 launches) |
|---|---:|---:|
| Standalone executable | 448 ms | 1,188 ms |
| Checkout, across tested Python versions and launch methods | 261 to 317 ms | 992 to 1,031 ms |

- Matched Python 3.13.18: the checkout saved 40.2% of startup wall time (paired bootstrap 95% interval: 38.7% to 41.3% lower) and 15.0% on the short PGN command (13.2% to 16.2% lower). The standalone executable unpacks at startup; both builds used the same engine for analysis.
- In process, Python 3.15.2 parsed and serialized championship Game 12 in 2.48 ms versus 2.88 ms on 3.11.18. The median paired change was 13.4% lower (95% interval: 12.5% to 14.4% lower). Short-command wall time did not improve. Python 3.11 remains the supported minimum.

## Verification and release status

- On January 2, all 14 Python tests passed on the locked development environment. The 11 tests in the December audit passed on Python 3.11 and 3.13. The frozen Bun install, build, and Worker deployment dry run passed with all three Durable Object bindings. The dry run did not deploy or establish live throughput.
- The latest release is [`stockfish-dev-20270101-2f36050f`](https://github.com/AaravJuneja/flagfall/releases/tag/stockfish-dev-20270101-2f36050f), published January 2. This audit has not checked its files.
- The last release checked here, [`stockfish-dev-20261213-84eda064`](https://github.com/AaravJuneja/flagfall/releases/tag/stockfish-dev-20261213-84eda064), contains direct Linux x86-64, Apple Silicon macOS, and Windows x86-64 executables, a license archive and checksums. The [publishing run](https://github.com/AaravJuneja/flagfall/actions/runs/49240401489) passed for all three platforms. This audit downloaded the assets, matched all four published SHA-256 digests and verified GitHub build attestations for all three executables. The published executables predate this source update.
- The historical Linux updater smoke test installed and checked the raw executable; a second run reported it was current. Runtime beyond the release CI targets is untested.
- On December 16, `uv lock --upgrade` advanced `multidict` from 7.2.1 to 7.3.0; `uv tree --locked --outdated --all-groups` reported no remaining updates. Bun's package refresh left the browser lockfile unchanged. OSV-Scanner 2.7.1 found no issues in the refreshed lockfiles. The pinned GitHub Actions and scanner matched the latest stable releases, and the native Stockfish pin matched the latest published development build.
