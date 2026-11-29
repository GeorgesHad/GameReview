# Football Match Review

Football Match Review is a private match review app for coaches and players. Coaches use `/app` to manage category matches, upload original footage, and append or edit timestamped analysis. Players can browse published matches and their visible notes. The DEV video lab remains available for upload, seeking and deletion checks.

The approved [requirements](football_review_implementation_requirements.md), [architecture](ARCHITECTURE.md), [roadmap](PROGRESS.md) and [OpenAPI contract](docs/openapi.yaml) describe the scope and what each phase can verify.

## Develop and review in the cloud

Open a checkout in the cloud workspace. The Node version is pinned in `.nvmrc`. GitHub Actions runs the same foundation checks on PRs and branch pushes. Authors and reviewers can use the CI results and, after provisioning, the deployed DEV URL. A local installation is optional.

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run check:deploy
npm run test:e2e
```

Use `npm run dev` for the emulated Worker and built frontend in a development shell. `npm run start -- --ip 0.0.0.0 --port 8787` serves an existing build. Playwright builds the test frontend with fixture values and manages its own server on port 4173. Use Google Chrome or Chromium with H.264 decoding. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to the installed browser executable, as CI does with Google Chrome. When the workspace home is read-only, set `npm_config_cache` and `XDG_CONFIG_HOME` to writable directories before running the tools.

The checks need no cloud credentials. The migration tests use embedded PostgreSQL with stand-in Supabase roles. Wrangler dry runs compile both Worker configurations. The browser tests use desktop and mobile Chromium profiles and a synthetic H.264 MP4. They simulate Supabase and R2 responses, test retries and reselecting the original after a reload, compare the direct upload bytes with the fixture, and exercise native playback against simulated range responses.

## Deploy the Phase 1 shell

The shell and liveness endpoint need a private GitHub repository and a Cloudflare Workers Free account. Set up Supabase and R2 separately for Phase 2. The following steps remain owner actions when there are no provider accounts configured.

1. In Cloudflare **Workers & Pages**, set up the account's `workers.dev` subdomain. Keep the Workers Free plan. Wrangler will create `football-match-review-dev` and `football-match-review-prod` on their first deployments. Use the `workers.dev` URLs and leave preview URLs disabled. Use the workflow in this repo as the deployment source and leave automatic Cloudflare Git builds disabled.
2. In Cloudflare **Account API tokens**, create two separate tokens using **Edit Cloudflare Workers**, limited to the intended account. If both Workers share one account, script-edit permission is account-scoped. Retrieve the Account ID from the Cloudflare dashboard.
3. In GitHub **Settings → Secrets and variables → Actions**, add these repository secrets and variables. Use distinct tokens and keep repository write access restricted. Private repositories on GitHub Free can use repository secrets, so the workflow uses those for deployment credentials.

   | Setting | DEV | PROD |
   | --- | --- | --- |
   | Actions secret | `CLOUDFLARE_DEV_API_TOKEN` | `CLOUDFLARE_PROD_API_TOKEN` |
   | Actions variable for account ID | `CLOUDFLARE_DEV_ACCOUNT_ID` | `CLOUDFLARE_PROD_ACCOUNT_ID` |
   | Actions variable for HTTPS origin | `CLOUDFLARE_DEV_BASE_URL` | `CLOUDFLARE_PROD_BASE_URL` |
   | Origin shape, with no trailing slash | `https://football-match-review-dev.<subdomain>.workers.dev` | `https://football-match-review-prod.<subdomain>.workers.dev` |

4. Merge the reviewed foundation PR with a merge or squash commit. Create `develop` from `main` in GitHub after configuring DEV. A push to `develop` runs CI and deploys DEV. The deployment smoke check expects the submitted commit at `/api/v1/health` and checks that `/` serves the app. Open the DEV URL and confirm **API operational** on the shell.
5. After validating DEV, use **Actions → CI and Worker deployment → Run workflow** on `main` to deploy PROD. The workflow reruns CI and verifies that the selected commit belongs to a merged PR to `main` with an active approval on its final head. GitHub requires a reviewer other than the PR author. Use merge or squash to retain the PR association that the check uses.

Use Cloudflare **Worker → Logs** to inspect request IDs, safe route labels, status and timing, and compare the deployed version and Git SHA with the health response. For a Worker rollback use **Worker → Deployments** and select a known good version. Check database compatibility before rolling back. Worker rollback leaves database migrations and data in place.

## Deploy Phase 3.2 on DEV

1. The `develop` push runs the existing DEV Worker deployment. Run **Actions → Apply Supabase migrations** on `develop` first with **Apply** unchecked, then with **Apply** checked. Verify `20261129050000` (usernames, admin role, directory and player assignment) and `20261129060000` (DEV video guard) in both history columns. Apply any pending earlier migration first. Coordinate the deploy and migration since the old Worker expects the old role and login contract. A Worker rollback alone cannot reverse this schema cutover.
2. In **DEV Supabase → Authentication → Sign In / Providers → Email**, leave the email provider enabled for the internal password exchange. Set **Minimum password length** to `6` and **Password requirements** to no required characters. Keep public signup and anonymous sign-ins disabled. New accounts are confirmed through the Auth Admin API and no user needs to confirm an email or set up SMTP. Supabase still enforces its 72-byte password boundary. In **Authentication → Rate Limits**, enable **IP Address Forwarding** when the Worker uses a modern `sb_secret_` key, so Supabase can rate-limit brokered sign-ins by the Cloudflare client IP. Legacy keys continue to use Supabase's server-IP rate limits. The existing Worker variables, secrets and private `gamereview` bucket can be reused.
3. Existing accounts keep their Supabase Auth UUID, password and memberships. The migration derives the username from the lowercase part before `@`, replaces unsupported characters with hyphens, trims leading and trailing hyphens or underscores, and limits the result to 48 characters. The lowest UUID gets a valid colliding name. Other collisions and invalid names receive `legacy-` followed by the UUID without dashes. Look up the **actual** username for the owner or another legacy user using their UUID from **Authentication → Users** and the SQL Editor. Share usernames privately with their owners. No password reset is needed.

   ```sql
   select username from public.account_usernames
   where user_id = '<auth-user-uuid>'::uuid;
   ```

4. Sign in to `/app` as the migrated owner with that username and the existing password. Existing elevated coaches are now **Admins** with the same team-local permissions. In **Team directory**, verify name and username search and role, category, and status filters. In **Category roster → Add existing player**, search and assign an active player from the same club. If the prior assignment is inactive, it is reactivated. Check that a coach cannot see the directory, manage coaches, or assign players outside their scope. A player sees only their authorized categories and no roster actions. Create a test account using a unique username and a six-character password without character-class rules, then verify sign-in, password change and an eligible reset. Retest `/video-poc` as the configured team's admin.

For a user from another club, the existing owner-approved linking procedure remains separate. The owner verifies the intended identity and their control of the password, then approves the team/user UUID pair. An admin can use **Link approved account** in the target category. The approval expires in seven days and is consumed on linking. Same-club player assignment does not use this workflow.

```sql
insert into public.team_link_approvals (team_id, user_id)
values ('<team-uuid>'::uuid, '<auth-user-uuid>'::uuid)
on conflict (team_id, user_id) do update set expires_at = now() + interval '7 days';
```

For PROD later, use its separate project and apply `20261129050000`. The DEV lab migration applies only on `develop`. Keep the separate Supabase Worker bindings and `PROD_SUPABASE_URL` / `PROD_SUPABASE_PUBLISHABLE_KEY` build variables.

## Enable the DEV video lab

The Phase 1 DEV Worker and deployment smoke test have passed. The following setup applies to `football-match-review-dev` only. Production continues to serve the foundation shell.

1. In the **DEV Supabase project**, follow the [Supabase setup](#supabase-projects-and-initial-owner) for password sign-in and `SUPABASE_DEV_DB_URL`. After merging Phase 2, run **Actions → Apply Supabase migrations** on `develop`, first to plan and then with **Apply** checked. Verify versions `20261127000000` and `20261128000000` in both columns of the run output. The workflow includes the video migration only on `develop`. Create or confirm the DEV user and provision their active `admin` membership using the setup SQL. Keep the team UUID.
2. In Cloudflare **R2 Object Storage**, create or select a dedicated DEV test bucket with Standard storage. Leave **Public Development URL** and **Custom Domains** disabled. Set the exact DEV origin and enable the multipart lifecycle fallback as shown in [Private R2 buckets](#private-r2-buckets). Under **Manage API Tokens**, create an R2 **Object Read & Write** token with **Apply to specific buckets only** and select only the DEV bucket. Save the displayed access key ID and secret access key securely. The Cloudflare deployment token cannot substitute for those credentials.
3. Open **Workers & Pages → football-match-review-dev → Settings → Variables and Secrets**. Add the following values. DEV Wrangler deploys preserve dashboard variables. The Worker uses the standard S3 endpoint for the selected account, so it needs no native R2 binding.

   | Type | Name | Value |
   | --- | --- | --- |
   | Text | `SUPABASE_URL` | DEV project URL, `https://<project-ref>.supabase.co` without trailing slash |
   | Text | `SUPABASE_PUBLISHABLE_KEY` | DEV publishable key from the Supabase API Keys page |
   | Secret | `SUPABASE_SERVER_SECRET_KEY` | DEV Supabase server secret key |
   | Text | `VIDEO_POC_TEAM_ID` | UUID of the active DEV team from step 1 |
   | Text | `R2_ACCOUNT_ID` | Cloudflare account ID shown by R2, 32 hex digits |
   | Text | `R2_BUCKET_NAME` | Exact private DEV bucket name |
   | Secret | `R2_ACCESS_KEY_ID` | Access key ID from the bucket-scoped R2 credential |
   | Secret | `R2_SECRET_ACCESS_KEY` | Secret access key from the same credential |
   | Text, optional | `VIDEO_POC_LIMIT_BYTES` | Combined DEV match and lab budget in decimal bytes. Defaults to `250000000`. |

   Save and deploy the Worker settings. Keep the bucket and configured team fixed while recordings or reservations remain. Use the standard account S3 endpoint (`https://<account-id>.r2.cloudflarestorage.com`) for this proof of concept, which assumes a bucket outside a jurisdiction-specific R2 endpoint.
4. In **GitHub → Settings → Secrets and variables → Actions → Variables**, add `VIDEO_POC_SUPABASE_URL` and `VIDEO_POC_SUPABASE_PUBLISHABLE_KEY` with the matching DEV URL and publishable key. Set them before merging to `develop`, or re-run the latest push workflow on `develop` afterward. The deploy job includes them in the DEV frontend build. Open the deployed DEV shell and select **Open DEV video lab**, or visit `/video-poc` on that origin. Complete the check below before treating Phase 2 as live.

### Verify the live upload and playback path

1. Start signed out. `GET /api/v1/video-poc/recordings` on a configured DEV Worker should return `401`. Sign in on `/video-poc` with the confirmed DEV admin using their username. Regular coaches and players receive `403` from the Worker.
2. Upload a short, non-sensitive fast-start MP4 with H.264 8-bit 4:2:0 video and AAC audio or none. The checked-in synthetic clip at `tests/fixtures/video-poc.mp4` is suitable for the first smoke check. For a multi-part smoke check under the default cap, use a compatible clip larger than 32 MiB. In browser DevTools **Network**, verify that `PUT` part requests reach the private R2 S3 host, that `ETag` is exposed, and that Worker requests contain only metadata. Compare the lab file size with the original size. The SHA-256 shown is the browser-computed source digest, which is used to verify the reselected file. An R2 multipart ETag does not verify a whole-file SHA-256.
3. Pause or interrupt a larger upload and reload the lab. Sign in again, use **Reselect file** on the incomplete row, and select the same file. Confirm R2 receives only unfinished or invalid-size parts. Sessions expire after 24 hours. Delete expired sessions to release their reservation. A failed or ambiguous start/completion can show a three-minute operation window before retry or deletion is available.
4. Confirm the recording list makes no video request. Open the player, then seek to a late timestamp and play a short start/end range. Verify native position and pause behavior. On a longer clip, check R2 requests for `Range` and `206 Partial Content` with `Content-Range`. Browsers may prefetch metadata, keyframes and extra bytes. Use a longer clip to test a seek away from the already buffered interval. Test on real target devices, including mobile Safari/Chrome, and verify **Renew playback URL** resumes at the previous position when a URL expires.
5. Select **Delete** and confirm. Check that the lab releases capacity and the object is absent in the R2 dashboard. Check cleanup of an interrupted upload, plus CPU and errors in DEV Worker observability. Keep signed URLs private. A previously issued URL is usable until its expiry or object deletion. The URL carries a SigV4 key identifier, while the signing secret stays on the Worker.

The lab uses sequential 32 MiB parts, upload URLs valid for up to 15 minutes, and 30-minute playback URLs. It reserves bytes transactionally against one shared DEV budget and allows up to 20 recordings and open reservations combined. Test multi-GB uploads only after checking account-wide R2 usage and approving a temporary DEV cap that fits below the 10 GB budget alongside other usage. The maximum supported lab cap is `9750000000` bytes. Revert to `250000000` and delete all test objects and reservations afterward. The app does not account for unrelated bucket activity or make R2 a hard billing cap.

### Diagnose a failed R2 upload

In Cloudflare **Workers & Pages → football-match-review-dev → Observability → Logs**, filter for `event = "r2.operation"` and `requestId` equal to the application ID shown by the lab or the `X-Request-ID` response header. For the initial upload, add `operation = "CreateMultipartUpload"`. For failures only, add `outcome = "error"`. Inspect `category`, `stage`, `providerStatus`, `providerCode`, `providerRequestId` or `providerRayId`, `exceptionType`, `reason`, and `durationMs`. Presigning does not contact R2, so its provider fields are empty. For CPU usage, inspect the invocation's `$workers.cpuTimeMs` and `$workers.outcome` separately. The R2 duration is wall time.

- `authorization_failure`: check that the access key ID and secret belong to the same R2 key pair and that it has **Object Read & Write** access to the DEV bucket. For `SignatureDoesNotMatch`, also check the endpoint and signed headers.
- `bucket_not_found` or `unexpected_redirect`: verify the exact bucket name, account ID, and the bucket's S3 endpoint in Cloudflare. The lab uses the standard endpoint documented above.
- `network_failure`, `runtime_exception`, `signing_failure`, or `malformed_response`: use `stage`, `exceptionType` and `reason` to distinguish timeout, runtime/API compatibility, signing and XML or metadata problems. Share the request ID and diagnostic fields when troubleshooting.

A failed start releases its reservation when signing or request setup failed before dispatch, or when R2 returned a definitive rejection. An ambiguous failure retains its reservation and three-minute protection window. For a stale **Starting** row, wait until **Delete** is enabled, then confirm deletion. The Worker checks the multipart list, aborts matching uploads, and checks that the object is absent before releasing quota. If cleanup fails, correct the R2 settings and retry deletion. The R2 lifecycle fallback cleans up parts but does not release the database reservation by itself.

To retire the lab, first clean up its recordings and reservations. A future forward migration can remove its table and reservation functions. Keep the shared Supabase and R2 Worker settings for match uploads, including the DEV storage cap. If retiring the lab build variables, supply the application with its own DEV Supabase public build settings first.

## Deploy and verify Phase 4 on DEV

1. The `develop` push runs **CI and Worker deployment**. Separately open **GitHub Actions → Apply Supabase migrations → Run workflow**, select `develop`, and leave **Apply** unchecked. Review the plan, then run it again with **Apply** checked. Verify these versions in both the local and remote history columns.

   | Version | Change |
   | --- | --- |
   | `20261129070000` | Match management, recording visibility and shared storage totals |
   | `20261129080000` | Permanent multipart reservations and cleanup transitions |
   | `20261129090000` | DEV-only lab shares the permanent match quota |
   | `20261129100000` | Manual notes, player visibility and atomic CSV import |

   The workflow uses the existing `SUPABASE_DEV_DB_URL` secret. Apply forward migrations without resetting DEV. Wait for the migration run and Worker deployment to succeed before opening **Matches**. If deployment finishes first, match calls may return `MATCH_DATABASE_FAILED` until the migrations finish.
2. Keep `R2_BUCKET_NAME=gamereview` on `football-match-review-dev`. Reuse its existing Supabase settings and bucket-scoped `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`. Keep the bucket private. The existing CORS policy must allow the exact DEV origin, `GET`, `HEAD`, and `PUT`, and expose `ETag` for upload and the documented range response headers for native preview. Keep the incomplete multipart lifecycle rule enabled. No new Worker binding, secret, bucket or plan is required.
3. Leave `VIDEO_POC_LIMIT_BYTES` unset or at `250000000`. It caps combined tracked match and lab usage in DEV. Permanent keys use `recordings/`; lab keys use `video-poc/`. A pending lab cleanup still consumes capacity. The cap excludes unrelated R2 activity and does not enforce an R2 billing limit. When provisioning PROD later, use its separate database, private bucket and credentials. Its optional `MATCH_STORAGE_LIMIT_BYTES` defaults to `9500000000`, and the DEV-only migration is excluded.
4. On the deployed `/app`, sign in as an authorized coach or admin and create a disposable draft in a category. Upload two compatible MP4s. To verify multiple parts under the DEV cap, use a file larger than 32 MiB. Interrupt an upload, reload, and select the same file using **Resume upload**. Check that the browser sends bytes only to private R2 and that only missing or incorrectly sized parts are sent again. Use **Preview video** to test native seeking and inspect the R2 range responses. Unfinished uploads expire after 24 hours and continue reserving space until explicitly cleaned up. A timed-out operation can retain a three-minute lease before retry is available.
5. Download the roster, recording references, and sample CSV from **Analysis notes → Import analysis**. Use the supplied membership UUIDs and map video references to available recordings. Preview valid and invalid rows, confirm the valid import, and add a manual note. Rename and reorder recordings. Verify the notes still point to their original timeline. Publish, verify visibility as assigned and unassigned players, then unpublish and verify new player reads and playback URL requests are denied. Previously issued R2 URLs may work until their 30-minute expiry or object deletion.
6. Explicitly delete the test recording or match. Check that its R2 object is gone and the reported capacity returns. If cleanup fails, retry from the item showing pending cleanup after correcting the cause. Confirm the DEV lab still works. Check Worker `$workers.cpuTimeMs` for upload signing, completion and CSV preview/confirm, and use the [R2 diagnostic filters](#diagnose-a-failed-r2-upload) for storage errors.

### Enable Phase 4.1 on DEV

Run **GitHub Actions → Apply Supabase migrations** on `develop`, review the plan with **Apply** unchecked, then rerun with **Apply** checked. Verify `20261129110000` in both migration history columns. It installs the transactional move function and updates the import validation functions. Existing notes, assignments, import receipts and media carry forward with the current configuration.

### Prepare analysis CSV files

The header is `Video,Start,End,Players,Note`. Use UTF-8, optionally with a BOM. Quote fields that contain commas, double quotes or newlines and double internal quotes. Enter any non-empty label in **Video**, such as `First Half`, `Camera 1` or `GOPR0012.mp4`. Use the same label for rows that share a recording. Surrounding whitespace is trimmed and references are case-sensitive. Enter recording-relative times as `HH:MM:SS` or `HH:MM:SS.mmm` with an end later than the start and at or before the recording duration. Separate active membership UUIDs with semicolons, or enter `ALL` alone for every currently authorized player in the match category. Each import may contain 1–50 rows, up to 32 KiB with at most 20 recipients and 4,000 characters of feedback per row. Each match supports up to 24 recordings.

Select a CSV in **Import analysis** to see each video reference and its row count. Exact stable keys are selected automatically. You can override them or map several labels to the same available recording. Titles and filenames are displayed in the dropdown for you to choose. Select **Confirm video selection** after editing the choices, review the resolved recording titles and ranges, then select **Confirm and append notes**. Confirmation rechecks all rows and appends them in one transaction. If it times out, use **Retry confirmation** to submit the same CSV, mappings and import ID.

To move existing notes, apply **Filter by video**, select individual notes or **Select all visible notes**, then choose an available target and select **Change video**. This selects across the notes already loaded, with a limit of 500 per move. Use **More notes** to load another page or narrow the filters for a smaller batch. When a range exceeds the target duration, the app lists the affected notes and leaves the entire selection where it is. Moving notes preserves their text, times and audience assignments. You can also change the recording in **Edit note**, including after publication. Unpublish before adding or deleting recording files.

## Verify Phase 5 on DEV

1. In GitHub Actions, run **Apply Supabase migrations** on `develop`. Review the plan with **Apply** unchecked, then rerun with it checked. Verify `20261129120000` on both sides of the migration history and apply `20261129110000` if it is pending. The Phase 5 migration adds a database function for atomic note deletion. Use the existing Worker, Supabase project, private R2 bucket and CORS settings.
2. Create a disposable published match with two ordered, compatible MP4s. Add personal notes for two different players and a note for all players. As the first player, switch categories and verify the correct match list and score. Open the match and verify that only the first player's notes and the shared note appear. In DevTools **Network**, clear the log and disable the cache. Opening the match should request match and note data without a playback authorization or media request. Verify that a draft or a direct link outside the account's category is denied.
3. Choose **Watch match**. Verify the video order, full-length seeking, note markers, jumps from notes, speed, sound and automatic transition at the end. Choose **Watch my highlights** and select a late note. Verify the start and pause at its end, replay, and choose **Play all highlights** to test transitions including a different video. During playback, pause, skip in both directions, select another note, and switch modes while a video is loading. Verify playback follows the latest choice. If autoplay is blocked, use **Play**.
4. On desktop, wheel-zoom around the pointer and drag while zoomed. On real iPhone and Android devices, pinch and pan in portrait and landscape. Verify zoom stops at 4×, reset returns to 1×, and fullscreen or its expanded fallback retains the controls. Repeat from a coach's **Preview video**, switch videos in the preview, and close it. Check that zoom alone triggers no new signing request or source reload.
5. To test expiry, pause before the end of a video, set speed and zoom, wait beyond the signed URL's 30-minute life, then resume or seek beyond the buffer. Verify a new authorized URL and the previous position, speed, zoom and play/pause behavior as applicable. Repeat during an extended session with separated highlights. For denial, unpublish the match or remove the test player's category access during the pause, then wait for expiry and retry. Renewal should stop with an access message. Previously issued URLs may remain usable until expiry or object deletion.
6. Use a fast-start MP4 large enough that a partial review is measurable, ideally 80–150 MB within DEV quota. Add a short note near the end and another far earlier. Reload with cache disabled, clear **Network**, play those two notes, then select **Stop video**. Filter the private R2 host and record browser, file size, requested byte offsets, response status and total transferred media bytes. Expect `Range` and `206 Partial Content` from R2 and a transferred total below the complete object size. Metadata, keyframes and browser buffering can add bytes around the selected interval. Repeat on real target browsers. Keep signed URLs out of screenshots or shared logs.
7. As a coach, filter analysis by video. Select individual or all visible notes, verify the count and mixed checkbox state, and cancel a delete confirmation. Confirm deletion of disposable notes on draft and published matches. Verify the videos and unselected notes remain, the counts refresh, and selections clear when filters change. Verify a player or an out-of-scope coach cannot delete notes.

Automated checks exercise real Chromium playback against a local Range server, auth and provider simulations, and PostgreSQL authorization and atomic deletion. In one throttled local run, two one-second highlights at 220 and 65 seconds used about 7 MB from an 87.7 MB fixture. For a larger local bandwidth check, supply an approximately four-minute fast-start H.264 MP4 via `PLAYBACK_RANGE_MP4` and run `npm run test:e2e -- tests/e2e/playback.spec.ts`. Live R2 transfer and physical-device results are recorded separately.

The Phase 5 navigation and layout follow-up ships with the regular Worker deployment. After deployment, reopen a match from another category, including an older bookmarked link. Verify that changing category returns to its match list. Try player highlights and a coach preview in portrait, landscape and fullscreen. The inline player uses normal page scrolling. Fullscreen fits the video around the controls and keeps the controls reachable on very short screens.

## Deploy and verify Phase 6 on DEV

1. Let the `develop` deployment workflow build the Worker. Run **Apply Supabase migrations** on `develop`, review the plan with **Apply** unchecked, then rerun with **Apply** checked. Verify versions `20261129130000` (lifecycle and accounting), `20261129140000` (scoped match and upload routes), `20261129150000` (DEV lab accounting), and `20261129160000` (authorized storage breakdown) in the resulting history. The feature is ready when both the Worker and migrations are current.
2. Keep the existing private `gamereview` bucket, scoped R2 credentials, Supabase project and CORS policy. Confirm **Workers & Pages → football-match-review-dev → Triggers** lists `7 * * * *` after deployment. Wrangler declares `37 * * * *` for the separate production environment. Schedules are UTC. Keep infrastructure settings pointed at their original environment data and bucket.
3. Use a disposable match with two test videos and personal and shared notes. Publish with **Until manually archived** to confirm the default has no date. Choose a 7-, 14-, or 30-day availability period. Check the displayed archive date, change it, and cancel it while published. Confirm ordinary player access while the match is live.
4. Use **Archive match** and confirm. The player list, direct match and new playback requests should stop immediately. A previously issued URL may work until expiration or object deletion. As staff, find the match via **Archived matches** and verify original metadata, notes, and player assignments. Check the known test objects in R2 and the storage totals. **Retry cleanup** is available if an object still awaits disposal.
5. Try restoring a same-size modified file and then the exact original under a different filename. Interrupt and resume one restore. Verify that the first restored video remains stored while the second is pending, that the notes keep their timelines, and that players remain blocked. Test **Cancel restoration** on a disposable attempt. Restore both videos and explicitly select **Publish match again** with a new availability period.
6. To test automatic expiry without waiting days, create and publish a disposable DEV fixture first. Record its original footage and verify the match ID and category in the DEV application. As the DEV database operator, shorten its existing publication using the SQL below. This fixture's footage becomes eligible for deletion at the next scheduled run. Wait only for the selected short expiry and the next minute-07 UTC Cron. Before the Cron runs, verify that the player can no longer list, open or get new playback URLs for the match.

   ```sql
   update public.matches
   set expires_at = now() + interval '2 minutes', updated_at = now()
   where id = '<disposable-dev-match-id>'::uuid
     and category_id = '<disposable-dev-category-id>'::uuid
     and status = 'published';
   ```

7. In **Observability → Logs**, look for `event = "recording.schedule"`, then follow its `requestId` to `recording.maintenance` and `r2.operation`. Verify the archive retained the notes and the provider confirmed deletion before capacity returned. For a retry test, use a disposable match on a dedicated test setup with temporary provider access deliberately withheld, then restore access and retry. Verify a second Cron run is safe. Test permanent deletion of the disposable archived match only after checking its retained analysis.

### Retention and recovery

Keep an exact local copy of each video you may restore. Archive removes media and retains the match, recording identity and analysis. Restore uses a browser-computed SHA-256 and byte size to confirm the selected copy matches the stored original. The Worker verifies the final object size and content type. The browser checksum does not independently prove the bytes stored by the provider.

The dashboard separates bytes in available videos, active reservations and footage awaiting confirmed cleanup. DEV match uploads and the DEV lab share the same application cap. Category and match totals are limited to a user's authorized scope. The configured app budget covers tracked generations and reservations and is separate from Cloudflare billing. Keep unrelated objects outside the managed prefixes.

Each hourly Cron queues up to two expired matches and tries up to two queued generations, one expired permanent upload, one existing-object verification, and one expired DEV lab upload in DEV. Lease time is three minutes. Failed automatic cleanup backs off for 15 minutes and is eligible on the next hourly run. A manual retry can proceed when the lease is clear. A multi-video backlog may take several hours. Staff can advance cleanup one generation per request. Pending bytes continue to count until deletion and absence are confirmed. An interrupted completion can recover a verified object without starting over. Periodic checks quarantine inconsistent tracked generations and leave the other recordings intact. Unknown bucket objects are left to the operator. Investigate unexpected keys, stale leases and provider errors using request IDs before changing bucket configuration or touching data.

Phase 7 still covers load tests, physical-device playback, live R2 range bandwidth and signed URL expiration. Browser and embedded database checks for Phase 6 use simulated provider behavior.

## Prepare DEV and PROD data services

### Supabase projects and initial owner

1. In Supabase, create two Free projects with distinct database passwords. Use DEV test users and fixtures and keep PROD for real users. Confirm that the organization has capacity for two active Free projects and restore paused Free projects from the dashboard before deploying integrations.
2. In **Authentication → Sign In / Providers**, enable the email/password provider and disable new-user signup and anonymous sign-ins. In **Authentication → URL Configuration**, set **Site URL** to the corresponding `workers.dev` origin. Add only exact redirect URLs if a later flow needs them. The operator creates confirmed users through the trusted dashboard or server Admin API. This avoids needing custom SMTP for initial provisioning.
3. In each project choose **Connect → Session pooler**. Copy the PostgreSQL connection string, substitute its own database password with reserved URI characters percent-encoded, and require TLS with `sslmode=verify-full`. Keep the entire connection string in GitHub Actions repository secrets as `SUPABASE_DEV_DB_URL` or `SUPABASE_PROD_DB_URL`. Use port 5432 in the session pooler connection supplied by the dashboard. The runtime Worker does not use the migration URL.
4. In GitHub **Actions → Apply Supabase migrations**, choose `develop` for DEV or `main` for PROD when provisioning it later. Run the plan with **Apply** unchecked, then run with **Apply** checked after reviewing it. Apply and verify DEV first. The workflow uses the Supabase CLI to maintain migration history and prints the applied versions. The first migration should list `20261127000000` locally and remotely. Keep production migrations compatible with the currently deployed code and run them from reviewed commits.
5. In the target project's **Authentication → Users**, add the initial password user through the operator flow, mark it confirmed, and copy the resulting UUID. For a new bootstrap use `user-<username>@login.gamereview.invalid` as its internal identifier. If the user was migrated, keep the original Auth address and existing username. In **SQL Editor**, run `select gen_random_uuid();` to obtain a stable team UUID, then substitute those UUIDs and appropriate display names in the following transaction. DEV may use a team from `supabase/fixtures/dev_teams.sql` after running that optional fixture through SQL Editor.

   ```sql
   begin;
   insert into public.profiles (user_id, display_name)
   values ('<auth-user-uuid>'::uuid, '<owner-display-name>')
   on conflict (user_id) do nothing;

   insert into public.teams (id, name)
   values ('<team-uuid>'::uuid, '<team-name>')
   on conflict (id) do nothing;

   insert into public.account_usernames (user_id, username)
   values ('<auth-user-uuid>'::uuid, '<lowercase-username>')
   on conflict (user_id) do nothing;

   insert into public.team_memberships (team_id, user_id, role)
   values ('<team-uuid>'::uuid, '<auth-user-uuid>'::uuid, 'admin')
   on conflict (team_id, user_id) do nothing;
   insert into public.categories (team_id, name)
   values ('<team-uuid>'::uuid, 'General')
   on conflict do nothing;
   commit;

   select team_id, user_id, role, active from public.team_memberships
   where team_id = '<team-uuid>'::uuid and user_id = '<auth-user-uuid>'::uuid;
   ```

   Verify the selected membership is active and `admin`. Use a new UUID for a new team and escape SQL text values by doubling any single quotes. Keep initial passwords in a secure credential manager and use a private channel to share login details.

### Private R2 buckets

1. In Cloudflare **R2 Object Storage**, activate R2 if needed and review its billing terms. Create two Standard storage buckets, one per environment. The existing DEV bucket is `gamereview`. A separate PROD bucket can be created during production setup. Keep public development URLs and custom domains disabled.
2. In R2 **Manage API tokens**, create separate **Object Read & Write** S3 credentials scoped to each corresponding bucket. Retain the S3 account endpoint, bucket name, access key ID and secret access key securely. The app deployment token serves a separate purpose.
3. In each bucket's **Settings → CORS Policy**, install this policy with that environment's exact origin. The signing integration may require additional signed request headers. Add them explicitly if the DEV POC verifies that need.

   ```json
   [
     {
       "AllowedOrigins": ["https://football-match-review-dev.<subdomain>.workers.dev"],
       "AllowedMethods": ["GET", "HEAD", "PUT"],
       "AllowedHeaders": ["Content-Type", "Range"],
       "ExposeHeaders": ["ETag", "Accept-Ranges", "Content-Range", "Content-Length"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

4. Under **Object Lifecycle Rules**, verify an **Abort incomplete multipart uploads** rule, with seven days as the initial fallback. Upload sessions expire after 24 hours and become eligible for hourly cleanup. Manual cancellation also verifies provider cleanup before releasing capacity. Check storage and operations in the R2 dashboard and monitor account billing and any available usage alerts. R2 measures account-wide GB-month and operations. The planned app caps are 0.25 GB DEV and 9.5 GB PROD, leaving a 0.25 GB nominal margin. R2 can bill for usage outside its free allowance. Keep test clips small, remove them after testing and approve any temporary cap adjustment before a large-file test.

### Runtime settings for later phases

Set Worker secrets as encrypted values on the exact Worker. The lab settings above apply in DEV. Use names from the implementation when activating later integrations.

| Phase | Non-secret Worker config | Worker secrets |
| --- | --- | --- |
| Foundation | `APP_ENV` and `WORKER_VERSION` are set by Wrangler | None |
| Retention | Cron schedule and bounded cleanup settings scoped to each Worker | Use the same environment's existing Worker secrets |

Use the Supabase project's **Settings → API Keys** for the publishable and server secret keys. Keep the server key and R2 signing credentials on the Worker. R2 operations will use the S3 endpoint. Wrangler declares the hourly cleanup schedules. Inspect **Triggers** after deployment to confirm the schedule for the deployed environment.

## Recovery and validation

Keep original uploaded MP4 bytes separately under owner control. Before a production migration, run the [Supabase logical backup procedure](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore) using a trusted cloud runner with the matching project connection. Keep schema, roles, data, migration history and any required Auth records in an owner-controlled encrypted location. Keep provider settings and key rotation instructions separately, and check Auth recovery on a disposable environment before relying on backups. A database or Worker rollback cannot recover deleted R2 bytes on its own.

The owner confirmed live DEV testing through Phase 4. Phase 4.1 automated tests cover mapping, safe retries and atomic reassignment in PostgreSQL and browser workflows. Run the [Phase 4.1 migration](#enable-phase-41-on-dev) to enable those workflows. Phase 7 includes load testing for Worker CPU consumption, CSV imports and concurrent users. Use the match-specific template for live imports. The checked-in CSV is a format example with fixture identities.
