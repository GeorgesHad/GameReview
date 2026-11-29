# Phase 7 performance and verification

## Changes and measured effects

The owner observed occasional CSV preview invocations at about 13 ms of Worker CPU and video previews at about 5–10 ms. These are prior live spot observations. Cloudflare documents a 10 ms Free limit per HTTP and Cron invocation and describes limited CPU flexibility. Capture CPU and invocation outcome in DEV before drawing a capacity conclusion. [Worker CPU limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)

CSV preview and import now collect quoting errors once and skip UTF-8 allocation when the string length guarantees it fits the byte limit. They retain the quoting checks, actual byte-limit enforcement for larger inputs, recipient validation, limits and transactional confirmation. A local Node 24 microbenchmark used a synthetic 50-row valid CSV with no explicit mappings. After warming both revisions, it compared the median of 12 alternating trials of 3,500 parses each. Median batch-average parse time was 121.2 µs on `836a698` and 107.5 µs on the Phase 7 code, about 11% lower. That benchmark measured elapsed time in Node for the parser alone. Live Worker CPU impact is pending.

Ordinary successful API and R2 console events are sampled by request ID, with 1 in 16 IDs selected. Health checks and state-changing maintenance and restore progress have their own entries. Failures preserve classifications and request IDs. A malformed successful match RPC response now reports a safe `MATCH_DATABASE_FAILED` at HTTP 502. Unexpected application errors record a safe `INTERNAL_ERROR` and exception type at HTTP 500.

| Area reviewed | Finding and follow-up |
| --- | --- |
| Auth and REST | Each protected call verifies identity with Auth and checks current scope in SQL. Compare Auth, REST wall time and Worker CPU separately. Permissions remain current on every request. |
| Match and notes SQL | Scoped listing, expiry, note timeline and assignment access, active-upload expiry and maintenance have indexes. Player note queries resolve readiness and assigned visibility in SQL. Staff recipient shaping and legacy match scope resolution can add work. Capture provider query plans using representative read-only workloads before changing access or index design. |
| Storage summary | Staff capacity requests have a scope RPC followed by aggregate totals. The per-team breakdown is lazy. Combined totals aggregate across tracked assets and the lab. Measure that query on larger real data before changing the schema. |
| JSON and CSV | Match and note APIs paginate lists. CSV remains capped at 32 KiB and 50 rows. Confirmation validates all rows in one SQL transaction with the existing idempotency receipt. |
| Multipart and playback signing | Bytes remain browser-to-R2. Completion verifies parts and final object metadata. The browser reuses the active source and the API signs again on renewal. Compare small and many-part completions separately in DEV. |
| Maintenance | Database claims and R2 cleanup are bounded per invocation. The local scenario exercised two scheduled ticks during concurrent staff/player traffic. A simulated R2 failure retained usage until the next eligible retry. |

## Local simulated load

Two VUs per scenario except lifecycle, which used one. The player run used two separate test accounts on the same match. Read windows were two seconds, with the local limiter configured to 120 requests/s. Write scenarios ran once per user. The actual Hono handlers and PostgreSQL functions ran against a disposable fixture. Supabase Auth/PostgREST transport and R2 were simulated in-process. The results describe the test fixture only and exclude internet and provider latency.

| Scenario | Requests | Average | Median | p95 | p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Auth | 224 | 2.45 ms | 1.40 ms | 3.08 ms | 16.17 ms |
| Player | 226 | 4.68 ms | 2.71 ms | 5.68 ms | 51.83 ms |
| Coach reads | 219 | 6.15 ms | 4.38 ms | 9.01 ms | 13.81 ms |
| CSV and manual notes | 22 | 6.21 ms | 3.91 ms | 21.30 ms | 23.87 ms |
| Storage upload and cleanup | 20 | 7.40 ms | 3.84 ms | 18.70 ms | 22.23 ms |
| Storage contention | 13 | 3.68 ms | 2.40 ms | 14.25 ms | 14.25 ms |
| Archive and restore | 15 | 5.53 ms | 3.77 ms | 20.06 ms | 20.06 ms |
| Staff traffic during maintenance retry | 220 | 3.01 ms | 2.22 ms | 5.57 ms | 11.40 ms |
| Player traffic during maintenance retry | 220 | 4.80 ms | 2.31 ms | 9.61 ms | 111.81 ms |

Read scenarios delivered about 103–113 modeled requests/s per independently paced run. There were zero unexpected client errors and timeouts. Contention produced one expected HTTP 409 and one successful reservation and returned to its original occupied total after cleanup. The scheduled test injected a provider failure and verified that charged cleanup bytes persisted through the retry window. Other migration tests cover team/category isolation, current membership, shared identity protections, match visibility and playback permissions, atomic CSV confirmation, note deletion/reassignment and reservation/restoration accounting. The test verifies the 9.5 GB limit with a 31,298-byte file and a low-cap collision exercise.

A separate CLI smoke run against a loopback HTTP stub completed 49 authentication and profile requests with no errors or timeouts. Full validation included npm clean install, lint, TypeScript, 71 Vitest tests including migration checks, a production build, both Wrangler dry runs, GitHub workflow lint and 24 Chromium desktop/mobile tests.

## Playback transfer

The desktop and mobile Chromium projects used an 87,696,356-byte, four-minute H.264 fixture and a throttled local HTTP Range server. Opening the match and notes initiated no transfer. Two one-second jumps at 220 and 65 seconds used **10,944,512 bytes across 4 requests** on desktop and **7,405,568 bytes across 9 requests** on mobile emulation, including startup and buffering. The test counted media payload written by the server and confirmed seeks beyond half of the file. Zooming and panning the buffered video issued no additional requests. A recording switch closed an active transfer for the previous source. The checks covered portrait, landscape, fullscreen and the short-screen expanded view. Existing deterministic playback tests exercise grant renewal and authorization denial, and browser checks verify the standalone PWA manifest and icons.

To reproduce with a synthetic fixture and Chromium on a trusted workstation or a cloud workspace with FFmpeg:

```sh
ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc2=size=640x360:rate=24 \
  -t 240 -an -c:v libx264 -threads 4 -preset ultrafast -crf 13 -g 48 -movflags +faststart /tmp/review-range.mp4
PLAYBACK_RANGE_MP4=/tmp/review-range.mp4 npm run test:e2e -- --grep 'real HTTP ranges'
```

For live DEV, use DevTools **Network** with caching disabled and the media filter. Clear the table and record zero media requests while opening a match and notes. Play two distant short highlights and record the status distribution, `Content-Range`, file size and **Transferred** bytes across R2 requests. Check again after zoom/pan and a recording switch. Inspect URL issuance only when playback needs it, including an existing selection across actual grant expiry. Keep the signed URLs and any HAR or screenshots with sensitive details private.

Pending live verification includes Worker CPU and outcomes for imports, previews, upload completion and Cron, actual R2 transfer and grant expiry, and install/playback in real iOS Safari and Android Chrome. Separate manual Phase 6 acceptance remains deferred by the owner. No hosted load or destructive live-provider tests were run during Phase 7.
