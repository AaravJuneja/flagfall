# Flagfall performance and release audit

December 2026. This report keeps the historical hosted and CLI benchmarks separate from the final local comparison. The [README](README.md) describes the current behavior and setup.

## Final browser audit

The comparison used three cold Chrome 155 runs per page and build, on the same Ryzen 5 4600H Linux machine. Runs alternated the checkout of [`7952efc`](https://github.com/AaravJuneja/flagfall/commit/7952efc) and the candidate. Both used a 412 × 823 mobile viewport, DPR 1.75, 4× CPU slowdown, and a local server with 150 ms emulated latency and 1,638 kbps download throughput. Both builds received the same finished Game 13 PGN and offline publisher status through local fixtures. Analysis opened unpaired. Cloudflare and the public internet were outside this benchmark.

The Watch board-ready time is when the first game position and its last-move label reach the DOM. Analysis board-ready time is when the board first has pieces. Blocking sums the portions of long tasks over 50 ms during the observed load window. Transfer is the compressed resource body total. Values are medians of three runs per cell.

| Page | Build | Board ready | LCP | Blocking | Layout shift | Transfer |
|---|---|---:|---:|---:|---:|---:|
| Watch | `7952efc` | 1.57 s | 1.02 s | 51 ms | 0.048 | 139.2 KB |
| Watch | Candidate | 1.44 s | 0.97 s | 58 ms | 0.048 | 142.4 KB |
| Analysis | `7952efc` | 0.730 s | 0.832 s | 0 ms | 0 | 113.6 KB |
| Analysis | Candidate | 0.728 s | 0.828 s | 0 ms | 0 | 113.7 KB |

Watch's median board-ready time was 130 ms earlier, with 3.2 KB more transfer and 7 ms more blocking. The baseline board-ready range was 1.45 to 1.61 s; the candidate's three runs rounded to 1.44 s. Analysis's differences were small. These local results do not measure the effect of real Lichess, Sesse, or Cloudflare latency.

### Live updates and requests

- **Moves:** Watch uses Lichess's round PGN stream directly. A live broadcast opened successfully in Chromium. Controlled Chromium verification covered chunked PGN, updates before the native relay connected, replay, exact native analysis, a stale fallback snapshot, and a final result without a new move. On interruption, Watch checks snapshots about every 10 seconds and attempts to resume streaming. No steady-state snapshot polling is needed while the stream is healthy.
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

- For this candidate: all 11 Python tests passed, the browser bundle built with the frozen lockfile, and the Wrangler dry run recognized all three Durable Object bindings and migrations. Live browser and Worker checks are described above.
- The [published release](https://github.com/AaravJuneja/flagfall/releases/tag/stockfish-dev-20261208-feb944e2) provides direct executables for Linux x86-64, Apple Silicon macOS, and Windows x86-64. All published SHA-256 digests matched in the original check. [The release run](https://github.com/AaravJuneja/flagfall/actions/runs/48209072563) passed on all three platforms, including Windows executable replacement. A subsequent [verification-only run](https://github.com/AaravJuneja/flagfall/actions/runs/48212834176) built, tested, and attested all three executables without modifying the release. The latest executable assets predate this candidate.
- A Linux updater smoke test installed the published raw executable in place. The installed bytes matched and a second run reported it was current. Runtime beyond the three CI targets is not covered by that release test.
- The [dependency scan](https://github.com/AaravJuneja/flagfall/actions/runs/48212797609) found no known vulnerabilities in the two lockfiles with OSV-Scanner 2.7.1. The six pinned actions matched their latest stable upstream releases at the time of that check. The lockfiles and action pins did not change in this candidate. Dependency checks and provenance are partial security evidence.
