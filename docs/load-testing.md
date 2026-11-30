# Load testing

Use the Node 24 version pinned in `.nvmrc`. The runner uses Node's built-in HTTP client and writes a JSON summary to stdout. It is separate from deployment. Ordinary CI runs only the credential-free fixture tests.

## Run on disposable fixtures

1. Install with `npm ci`. Start an application instance with test Auth, database and S3-compatible storage. Use dedicated accounts with the minimum role required for each scenario.
2. Publish a disposable match with one ready, compatible recording of at least one second for player, coach and CSV scenarios. Use a separate empty draft for upload and contention runs. For write runs name the target exactly `Load fixture <unique-id>` and supply its expected name as `LOAD_FIXTURE_OPPONENT`. Never point a local write exercise at the live Supabase project or R2 bucket.
3. Set the variables below in the test shell or cloud workspace's private environment settings. Supply credentials via `LOAD_ACCOUNTS_JSON` (an array of objects with `username` and `password`) or `LOAD_USERNAME` and `LOAD_PASSWORD`. Secrets must stay out of commands saved to shell history, transcripts and the repository.

| Variable | Purpose |
| --- | --- |
| `LOAD_BASE_URL` | HTTP origin only. Default `http://127.0.0.1:8787`. For an authorized hosted smoke run, use the current `CLOUDFLARE_DEV_BASE_URL` from the deployment settings. |
| `LOAD_TEAM_ID`, `LOAD_CATEGORY_ID` | Required scoped fixture UUIDs. |
| `LOAD_MATCH_ID`, `LOAD_RECORDING_ID` | Match UUID required except for `auth`. Optional recording UUID selects the ready recording for notes and playback. |
| `LOAD_SCENARIO` | One scenario from the table below. Defaults to `auth`. |
| `LOAD_PROFILE`, `LOAD_VUS`, `LOAD_MAX_VUS` | See concurrency ranges below. Set the maximum explicitly for `stress`. |
| `LOAD_DURATION_SECONDS`, `LOAD_MAX_RPS` | Read traffic window and global request pacing per run. Defaults are 10 seconds and 25 RPS locally. Local bounds are 2–180 seconds and 1–120 RPS. One-shot writes and cleanup finish independently of the read window. |
| `LOAD_DISPOSABLE_LOCAL=1`, `LOAD_FIXTURE_OPPONENT` | Explicit opt-in and exact match name for local write scenarios. Signed part URLs must point to loopback. |
| `LOAD_MP4` | Defaults to the checked-in 31 KB MP4. Upload tests accept no more than 8 MiB and exercise one part of the multipart protocol. The archive/restore scenario requires the exact fixture originally uploaded. |
| `LOAD_ALLOW_HOSTED=1` | Allows an intentional, read-only HTTPS smoke run against the existing DEV URL with dedicated accounts. Hard limits are 5 VUs, 60 seconds and 2 RPS per invocation. The runner stops on HTTP 429. |

| Profile | VUs | Default |
| --- | --- | --- |
| `smoke` | 1–5 | 2 |
| `normal` | 10–30 | 10 |
| `busy` | 30–60 | 30 |
| `stress` | 1–60, bounded by `LOAD_MAX_VUS` | Up to 5, or set `LOAD_VUS`. Starts users progressively over the first 60% of the window. |

The profiles set a test shape. Actual concurrency depends on pacing, provider latency and when each user starts. Each VU logs in once and reuses its session. Rotate distinct dedicated users through `LOAD_ACCOUNTS_JSON` to model simultaneous access to the same match. Hosted logins are spaced at least one second apart. Run one hosted smoke at a time and leave time between runs for the Auth rate-limit bucket to refill. Use the Auth dashboard for the project-specific settings. [Supabase Auth rate limits](https://supabase.com/docs/guides/auth/rate-limits)

```sh
LOAD_SCENARIO=auth LOAD_PROFILE=smoke npm run load:test
LOAD_SCENARIO=player LOAD_PROFILE=normal LOAD_VUS=15 LOAD_DURATION_SECONDS=30 npm run load:test
LOAD_SCENARIO=coach LOAD_PROFILE=stress LOAD_VUS=12 LOAD_MAX_VUS=12 npm run load:test
LOAD_SCENARIO=coach-write LOAD_DISPOSABLE_LOCAL=1 npm run load:test
LOAD_SCENARIO=storage LOAD_DISPOSABLE_LOCAL=1 npm run load:test
LOAD_SCENARIO=contention LOAD_VUS=2 LOAD_DISPOSABLE_LOCAL=1 npm run load:test
LOAD_SCENARIO=maintenance LOAD_PROFILE=smoke npm run load:test
LOAD_SCENARIO=lifecycle LOAD_VUS=1 LOAD_DISPOSABLE_LOCAL=1 npm run load:test
```

| Scenario | Exercise |
| --- | --- |
| `auth` | Concurrent sign-in, bearer validation, profile and account scope checks. |
| `player` | Match library and detail, visible personal and category-wide notes, scoped issuance and renewal. The second issuance exercises the API. Browser tests cover actual renewal timing and media transfer separately. |
| `coach` | Staff matches, roster, analysis and directory search for admin accounts. |
| `coach-write` | A valid preview, atomic confirmation and duplicate confirmation, then create, edit and delete a note. Uses synthetic text and removes the identifiable CSV note from the disposable fixture. |
| `storage` | Initiate concurrent multipart uploads, obtain a signed part URL, PUT original bytes directly, confirm provider parts, complete twice, and delete. |
| `contention` | Use a disposable instance with enough remaining capacity for one fixture but fewer than the number of VUs. The runner holds reservations until all attempts settle, requires accepted and quota-rejected attempts, checks combined usage against the byte limit, and verifies cleanup returns usage to its original value. Avoid unrelated writes while measuring this invariant. |
| `maintenance` | Ordinary staff reads and quota requests during maintenance. In the disposable integration fixture, this overlaps a direct scheduled invocation, a simulated failed expired-upload cleanup, provider recovery and a successful retry after the backoff. For a separate test instance, invoke its scheduler privately and run this scenario alongside `player`. |
| `lifecycle` | Archive and confirm cleanup of one disposable published recording, restore the exact original to the same recording ID, and republish explicitly. Review the disposable fixture before rerunning an interrupted write scenario. |

### Run the simulated provider suite

```sh
LOAD_PRINT_LOCAL=1 npm exec vitest -- run tests/integration/operational-load.test.mjs --disableConsoleIntercept
```

This suite constructs fresh SQL state with the checked-in migrations and runs the actual Hono routes against embedded PostgreSQL. It simulates Supabase's Auth and PostgREST transport and R2 object/part behavior. It invokes the same private scheduled handler that Cron uses. The R2 part PUT is confined to the test adapter. The suite requires no provider credentials, deploys nothing, and uses no real matches. To exercise actual HTTP transport, point the same runner at your own loopback app fixture.

### Interpret and correlate results

Use `totals` and `operations` for counts, request rate, arithmetic mean, nearest-rank median/p95/p99, HTTP status counts, timeouts and failures. Expected quota rejections appear in the HTTP distribution and the contention summary. A failed scenario exits nonzero. The timeout covers the fetch and response read. Request latency excludes client pacing, while overall throughput includes pacing and sign-ins. Use the run window and bounded `requestIds` samples to correlate operation labels and generated request IDs with logs. Credentials, notes and signed URLs are omitted.

In Cloudflare, open the DEV Worker **Observability → Logs** and select the UTC interval beginning at `startedAt`. Filter an application request ID or route and follow it to the invocation log. Success console events are sampled, so use invocation path, status and timestamp for other successes. Record each invocation's CPU time, wall time and outcome separately. In Supabase, use the same time window in Logs Explorer for Auth and Postgres/PostgREST and compare API traffic, DB load and egress in organization usage. Supabase does not receive the application's request ID. Correlate by time window, operation and status. [Operational runbook](operations.md)
