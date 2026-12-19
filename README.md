# Football Match Review

Football Match Review is a private match review app for coaches and players. Coaches use `/app` to manage category matches, upload original footage, and append or edit timestamped analysis. Players can browse published matches and their visible notes.

The approved [requirements](football_review_implementation_requirements.md), [architecture](ARCHITECTURE.md), [roadmap](PROGRESS.md) and [OpenAPI contract](docs/openapi.yaml) describe the scope and what each phase can verify.

## Develop and review in the cloud

The existing DEV environment is the only live environment. Push changes directly to `develop`. GitHub Actions runs validation and deploys automatically when checks pass. The workflow compares its Git revision with the deployed tag using `X-Expected-Revision` at `/api/v1/health`. The root redirects to `/app`. Use the cloud workspace with the Node version pinned in `.nvmrc`. A local installation is optional.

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

## Live deployment

The DEV application is served by the `gamereview` Worker on the `sportsfusion` account subdomain. Deployments use the existing private R2 bucket and Supabase project. [Open GameReview](https://gamereview.sportsfusion.workers.dev/app)

| GitHub Actions setting | Value |
| --- | --- |
| Secret `CLOUDFLARE_DEV_API_TOKEN` | Existing Worker deployment token from the Cloudflare account. |
| Variable `CLOUDFLARE_DEV_ACCOUNT_ID` | Existing Cloudflare account ID. |
| Variable `CLOUDFLARE_DEV_BASE_URL` | `https://gamereview.sportsfusion.workers.dev` |
| Variables `VIDEO_POC_SUPABASE_URL` and `VIDEO_POC_SUPABASE_PUBLISHABLE_KEY` | Existing public DEV Supabase settings for the browser build. |
| Secret `SUPABASE_DEV_DB_URL` | Existing PostgreSQL Session pooler URL for manual migrations. |

The PROD Wrangler settings are retained for future use and dry-run validation. GitHub Actions deploys only DEV from `develop`. Complete the dashboard checklist before pushing the origin migration. [DEV origin migration](docs/operations.md#dev-origin-migration) · [Live DEV operations](docs/operations.md)

## Analysis Studio for coaches

1. Open **Analysis Studio** and choose your team and category. Create a session and add one or more local recordings. A match is optional. In **Recording settings**, name and reorder the recordings. On reopening a session, select the original files again, including files you have renamed.
2. While watching, press `1`, `2`, `3`, or `4` to capture the last 5, 10, 15, or 30 seconds. Use `N` for a custom range starting with the last 10 seconds. In fullscreen or expanded view, the editor opens over the video. Press `Enter` to confirm remembered recipients, or use the arrows and `Space` to navigate and toggle selections. Search by name or username, or choose **Entire team**. Feedback is focused as soon as you continue. You can change recipients, edit either timestamp, or preview the segment. Press `Ctrl+Enter` or **Save & Resume** to resume at the captured position. **Cancel** closes the editor and restores playback. Escape closes it when the browser delivers the key to the page. If the session has an unfinished draft, the Studio opens it first.
3. Press `B` to mark a private bookmark while playback continues. Open **Private bookmarks** to jump, add a description, delete a bookmark, or turn it into an annotation. In **Annotations**, filter by player or recording, jump to a timestamp, or play the selected segment.
4. Choose **Export CSV** for one or more importer-ready files. Each file contains at most 50 annotations or 32 KiB of UTF-8 data. To submit from the Studio, open **Match and submission**, select a match in the same category, map the local references to available recordings, then preview and confirm the batch. The annotations arrive as match drafts. If a request is interrupted, reopen the same session and choose **Retry pending batches**. Confirmed batches stay recorded and are skipped on retry. Editing or deleting a submitted local annotation leaves the match note in place.

Local sessions, playback checkpoints, recipient history, and bookmarks live in IndexedDB for the signed-in account, team and category on this browser profile. Clearing site data removes the saved sessions and submission history. Export important feedback and keep the source videos. Studio checks duration, size and a SHA-256 fingerprint on reattachment. Small files are checked in full, and large files use up to nine 128 KiB samples. Large-file sampling catches common mix-ups and cannot detect edits outside the sampled regions. Native video playback and local editing can continue after the Studio and category roster load. Opening the app, authorizing the roster and submitting notes require a connection.

The existing `develop` workflow deploys the Studio with the rest of the app. It uses the existing app configuration, secrets, database schema, category roster and match CSV APIs. For DEV acceptance, test with an admin, a scoped coach, and a player. Reopen a session with two local recordings, retest the keyboard workflow and fullscreen on your coaching browser, and submit a disposable note to an existing DEV match with corresponding footage. Verify it arrives as a draft and that neither bookmarks nor local media are sent.

## Deploy Phase 3.2 on DEV

1. The `develop` push runs the existing DEV Worker deployment. Run **Actions → Apply Supabase migrations** on `develop` first with **Apply** unchecked, then with **Apply** checked. Verify `20261129050000` (usernames, admin role, directory and player assignment) and `20261129060000` (DEV video guard) in both history columns. Apply any pending earlier migration first. Coordinate the deploy and migration since the old Worker expects the old role and login contract. A Worker rollback alone cannot reverse this schema cutover.
2. In **DEV Supabase → Authentication → Sign In / Providers → Email**, leave the email provider enabled for the internal password exchange. Set **Minimum password length** to `6` and **Password requirements** to no required characters. Keep public signup and anonymous sign-ins disabled. New accounts are confirmed through the Auth Admin API and no user needs to confirm an email or set up SMTP. Supabase still enforces its 72-byte password boundary. In **Authentication → Rate Limits**, enable **IP Address Forwarding** when the Worker uses a modern `sb_secret_` key, so Supabase can rate-limit brokered sign-ins by the Cloudflare client IP. Legacy keys continue to use Supabase's server-IP rate limits. The existing Worker variables, secrets and private `gamereview` bucket can be reused.
3. Existing accounts keep their Supabase Auth UUID, password and memberships. The migration derives the username from the lowercase part before `@`, replaces unsupported characters with hyphens, trims leading and trailing hyphens or underscores, and limits the result to 48 characters. The lowest UUID gets a valid colliding name. Other collisions and invalid names receive `legacy-` followed by the UUID without dashes. Look up the **actual** username for the owner or another legacy user using their UUID from **Authentication → Users** and the SQL Editor. Share usernames privately with their owners. No password reset is needed.

   ```sql
   select username from public.account_usernames
   where user_id = '<auth-user-uuid>'::uuid;
   ```

4. Sign in to `/app` as the migrated owner with that username and the existing password. Existing elevated coaches are now **Admins** with the same team-local permissions. In **Members**, verify name and username search and role, category, and status filters. In **Members → Add existing player**, search and assign an active player from the same club. If the prior assignment is inactive, it is reactivated. Check that a coach sees only their scoped Members list and cannot manage coaches or assign players outside their scope. A player sees only their authorized categories and no roster actions. Create a test account using a unique username and a six-character password without character-class rules, then verify sign-in, password change and an eligible reset.

For a user from another club, the existing owner-approved linking procedure remains separate. The owner verifies the intended identity and their control of the password, then approves the team/user UUID pair. An admin can use **Link approved account** in the target category. The approval expires in seven days and is consumed on linking. Same-club player assignment does not use this workflow.

```sql
insert into public.team_link_approvals (team_id, user_id)
values ('<team-uuid>'::uuid, '<auth-user-uuid>'::uuid)
on conflict (team_id, user_id) do update set expires_at = now() + interval '7 days';
```

The database workflow on `develop` includes the DEV-only lab migrations.

### Delete a player or coach from a team

As a team admin, open **Members → Manage → Remove from team** on a player or regular coach. Confirm removal from the team and all its categories. Admin memberships are protected from deletion. Removed members disappear from Members and keep their login, other teams, and historical notes. For a temporary suspension, use **Edit details** and clear **Active team membership**. To remove access to a single category, clear its checkbox under **Manage categories**.

Apply DEV migration `20261130005000` through the **Apply Supabase migrations** workflow on `develop`. The workflow also applies its prerequisite `20261130004000` if it is pending.

### Change a player’s username

As a team admin, open **Members → Manage → Change username** for an active player whose account is managed exclusively by your team. Enter a unique username and select **Save username**. The player signs in with the new username and their existing password. Share the new username with them before their next sign-in.

In **GitHub Actions → Apply Supabase migrations**, select `develop` and run with **Apply** unchecked. Review the plan, then run with **Apply** checked and verify `20261130008000` appears in both migration history columns. After DEV deploys, rename a test player, sign out, and verify sign-in with the new username and existing password. Check that the old username is rejected and the player retains their category access. Provisioning a new account with a former username can still conflict with its original internal Auth address.

## Review match notes as a coach

Open **Analysis notes → Preview note** to see the clip and feedback together. Use **Previous note** and **Next note** to move through playable notes with the same publication status in the current filtered list. Review follows recording order and then timestamp. On narrow screens, the feedback sits below the video and the review buttons stay at the top.

Open **Search & filters** in Analysis notes or Members when you need to narrow the list. The count shows how many filters are applied, and collapsing the controls keeps those filters active. Archived match search, player note filters, and Studio annotation filters also open on demand.

## Prepare and upload recording qualities

1. In a draft match, enter a recording title and select a source video. GameReview reads its dimensions, duration, size, codecs, frame rate and video bitrate locally. Sampled rates are labelled as estimates.
2. Keep **Original quality** selected for unchanged H.264 MP4 with AAC or no audio, or select one or more compression presets. You can deselect the original. Presets that would upscale the source are disabled. The combined size estimate includes audio and container overhead. Actual encoded sizes vary.
3. Select **Prepare selected versions**. For compression, choose a writable local folder in the browser prompt. Versions are encoded one at a time and saved as separate MP4 files in that folder. You can cancel preparation and keep completed files. Preparation transfers no media.
4. Review the actual sizes and select **Upload prepared versions**. GameReview reserves storage for the full batch before any direct R2 transfers. Successful versions stay available if another fails. Use **Retry unfinished versions** or open **Recording qualities** and choose the exact saved file to resume after a reload. Keep the original and/or generated files used for upload. A fresh conversion may produce a different SHA-256.
5. To restore an archived match, open the recording’s quality list and restore the desired versions with their exact saved files. At least one ready version per recording is required before republishing. Each additional stored version counts toward the existing application budget. Playback, clip downloads and recording sharing use the highest available resolution, then bitrate.

Compression requires a secure browser context, AAC/H.264 support as needed, WebCodecs and writable File System Access. Use a current desktop Chrome or Edge browser, subject to the OS and available encoders. Original-quality uploads work independently of compression support. You can also convert externally and upload a compatible MP4 as the original. Conversion time, battery use and output size depend on the recording and device. Prefer a plugged-in desktop with sufficient free disk space for all planned outputs. AAC is copied when compatible or encoded if supported. A codec failure leaves the upload waiting for an explicit choice.

Browser encoders can allocate bits differently during fast pans at the same preset. [Compression quality measurements](docs/compression-quality.md)

For DEV rollout, open **GitHub Actions → Apply Supabase migrations** on `develop` after deployment. Run with **Apply** unchecked, review the plan, then run with **Apply** checked and verify `20261214000000` in both migration history columns. Existing single-file uploads remain available until the migration is applied. The private R2 bucket, CORS, credentials, Worker URL and storage budget use the existing configuration. Test with a short recording in the existing DEV environment and confirm that its qualities share one recording, each version counts toward the budget, a note still plays and downloads, and archiving removes each object. Check hardware performance and playback on physical devices where those results matter.

## Share a full recording

As a coach or admin, expand **Share recording** on a ready recording, then choose **Generate download link** and **Copy link**. Anyone holding the link can open and save the primary video file for seven days or until the underlying object is removed, whichever comes first. The recipient can use the browser’s save action if the video opens inline. Keep the link private. App permission changes cannot revoke an issued link individually, and sharing leaves the match’s retention schedule in effect.

## Watch match footage and notes

Tap or click the center to play or pause. Double-tap or double-click the left or right side to skip three seconds within the active recording or note. The center controls also offer three-second skipping. With the video player focused, press Left or Right Arrow to skip and Space to play or pause. Use the mouse wheel or pinch to zoom, drag to pan, and select the magnification indicator to reset. The lower overlay holds the timeline, speed, mute, and fullscreen controls.

Opening a match presents the first available highlight and its feedback with playback paused. This records that note as viewed. Matches with no available notes open in full-match mode. Highlight clocks show elapsed time within the clip. Selecting a personal note brings its segment into view. Use **Show note** to reveal the feedback, and use the chevrons on either side to move through the current filtered list. Navigation opens the newly selected note. An Unviewed review keeps its order as notes are marked viewed. Selecting a different filter or starting from the list again updates the queue. Use **Watch match** for the full footage.

## Deploy and verify Phase 9 on DEV

1. After the push to `develop`, open **GitHub Actions → Apply Supabase migrations** and choose `develop`. Run with **Apply** unchecked, review the plan, then run with **Apply** checked. Verify `20261130006000` (drafts and note views) and `20261130007000` (Members and category assignments) appear in both history columns. If pending, apply `20261130004000` and `20261130005000` in the same run. Coordinate this with the automatic DEV deployment and pause member and note changes until both jobs finish. Existing notes keep their published visibility, and Phase 9 starts new notes as drafts.
2. In **Cloudflare → R2 Object Storage → gamereview → Settings → CORS Policy**, verify the exact DEV origin `https://gamereview.sportsfusion.workers.dev` is allowed, `GET` and the `Range` request header are permitted, and `Content-Range` is exposed. The complete policy below also covers existing uploads and playback. Apply it only if the settings differ. Phase 9 reuses the private bucket, Worker configuration, credentials, and Supabase project. [Private R2 buckets](#private-r2-buckets)
3. Sign in as an admin and open **Members** with no global category selected. Check name and username search, role filters, **All categories**, and **Unassigned**. Use **Manage categories** to change more than one assignment in a single save. Sign in as a coach to check their category scope and **Add existing player**. Check that a player has no Members access and an admin cannot remove a peer admin.
4. Create a draft as one staff member and preview and publish it as another. Verify that staff can see the publication status and that note displays omit attribution. Test a CSV batch as drafts, and check that a published note stays private until the match is published. Open one note as its intended player and refresh. Compare their viewed indicator with the staff recipient list and match summary. Check that loading the list, staff preview, and preparing a download leave viewing status unchanged.
5. Use **Download clip** on a short published note from a long recording. In browser DevTools, check that bounded requests go directly to the private R2 S3 host and return `206` with an exposed `Content-Range`. Keep signed URLs private. Compare transferred bytes with the recording size, cancel one run, and save and play a second as a standalone MP4. Verify the incident and sound alignment on the devices you support, especially Safari on an actual iPhone or iPad. Include one recording without audio and exercise authorization again after unpublishing the match.

The downloader copies encoded H.264 and AAC samples in the browser. It can start up to two seconds early at the preceding keyframe and can extend up to 250 ms at the tail to preserve decodable samples. The app reports meaningful pre-roll and checks the resulting duration. Preparation stops at three minutes of requested footage, 48 MiB of media reads, 48 MiB of MP4 output, or two minutes of processing. It uses a 4 MiB read cache and up to 8 MiB per read. Shorter notes and recordings with closer keyframes can help when an export exceeds those limits. Use a current browser with `AbortSignal.any` and `AbortSignal.timeout`. The bundled Mediabunny 1.66.5 source is available under MPL 2.0. [Mediabunny source and license](https://github.com/Vanilagy/mediabunny/tree/v1.66.5)

## Configure DEV recording storage

Use the existing DEV Supabase project and private R2 bucket for match uploads. Configure the bucket with the exact DEV origin, a multipart lifecycle rule, and bucket-scoped **Object Read & Write** S3 credentials. [Private R2 buckets](#private-r2-buckets)

In **Cloudflare Workers & Pages → gamereview → Settings → Variables and Secrets**, set these values. The Worker uses the standard account S3 endpoint and existing DEV deploys preserve dashboard variables.

| Type | Name | Value |
| --- | --- | --- |
| Text | `SUPABASE_URL` | DEV project URL without a trailing slash |
| Text | `SUPABASE_PUBLISHABLE_KEY` | DEV Supabase publishable key |
| Secret | `SUPABASE_SERVER_SECRET_KEY` | DEV Supabase server secret key |
| Text | `R2_ACCOUNT_ID` | Cloudflare account ID shown by R2 |
| Text | `R2_BUCKET_NAME` | Exact private DEV bucket name |
| Secret | `R2_ACCESS_KEY_ID` | Access key ID from the bucket-scoped credential |
| Secret | `R2_SECRET_ACCESS_KEY` | Secret access key from the same credential |
| Text, optional | `VIDEO_POC_LIMIT_BYTES` | Existing DEV storage cap in decimal bytes. Defaults to `250000000`. |

The retired lab's historical migrations stay in the DEV migration history. Completed lab objects still count toward the cap, and the existing `VIDEO_POC_TEAM_ID` enables scheduled cleanup of expired legacy uploads. The app build still uses the existing GitHub public Supabase variables listed above. [Cost and usage](docs/operations.md#cost-and-usage)

New match recordings and restorations upload in parallel using one to ten 32 MiB transfer slots, depending on the number of parts. The progress display shows confirmed parts and active slots. Use **Pause upload** to stop transfers and **Resume upload** with the same original file to continue from R2's confirmed parts. [Multipart behavior and local benchmark](docs/operations.md#multipart-inactivity-and-the-r2-fallback)

### Diagnose a failed R2 upload

In Cloudflare **Workers & Pages → gamereview → Observability → Logs**, filter for `event = "r2.operation"` and `requestId` equal to the ID from the `X-Request-ID` response header. For the initial upload, add `operation = "CreateMultipartUpload"`. For failures only, add `outcome = "error"`. Inspect `category`, `stage`, `providerStatus`, `providerCode`, `providerRequestId` or `providerRayId`, `exceptionType`, `reason`, and `durationMs`. Presigning does not contact R2, so its provider fields are empty. For CPU usage, inspect the invocation's `$workers.cpuTimeMs` and `$workers.outcome` separately. The R2 duration is wall time.

- `authorization_failure`: check that the access key ID and secret belong to the same R2 key pair and that it has **Object Read & Write** access to the DEV bucket. For `SignatureDoesNotMatch`, also check the endpoint and signed headers.
- `bucket_not_found` or `unexpected_redirect`: verify the exact bucket name, account ID, and the bucket's S3 endpoint in Cloudflare. Compare the result with the standard account S3 endpoint.
- `network_failure`, `runtime_exception`, `signing_failure`, or `malformed_response`: use `stage`, `exceptionType` and `reason` to distinguish timeout, runtime/API compatibility, signing and XML or metadata problems. Share the request ID and diagnostic fields when troubleshooting.

A failed start releases its reservation when signing or request setup failed before dispatch, or when R2 returned a definitive rejection. An ambiguous failure retains its reservation and three-minute protection window. For a stale **Starting** row, wait until **Delete** is enabled, then confirm deletion. The Worker checks the multipart list, aborts matching uploads, and checks that the object is absent before releasing quota. If cleanup fails, correct the R2 settings and retry deletion. The R2 lifecycle fallback cleans up parts but does not release the database reservation by itself.

## Deploy and verify Phase 4 on DEV

1. The `develop` push runs **CI and Worker deployment**. Separately open **GitHub Actions → Apply Supabase migrations → Run workflow**, select `develop`, and leave **Apply** unchecked. Review the plan, then run it again with **Apply** checked. Verify these versions in both the local and remote history columns.

   | Version | Change |
   | --- | --- |
   | `20261129070000` | Match management, recording visibility and shared storage totals |
   | `20261129080000` | Permanent multipart reservations and cleanup transitions |
   | `20261129090000` | DEV-only lab shares the permanent match quota |
   | `20261129100000` | Manual notes, player visibility and atomic CSV import |

   The workflow uses the existing `SUPABASE_DEV_DB_URL` secret. Apply forward migrations without resetting DEV. Wait for the migration run and Worker deployment to succeed before opening **Matches**. If deployment finishes first, match calls may return `MATCH_DATABASE_FAILED` until the migrations finish.
2. Keep `R2_BUCKET_NAME=gamereview` on `gamereview`. Reuse its existing Supabase settings and bucket-scoped `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`. Keep the bucket private. The existing CORS policy must allow the exact DEV origin, `GET`, `HEAD`, and `PUT`, and expose `ETag` for upload and the documented range response headers for native preview. Keep the incomplete multipart lifecycle rule enabled. No new Worker binding, secret, bucket or plan is required.
3. Keep the current `VIDEO_POC_LIMIT_BYTES` value. The default is `250000000` bytes. Match keys use `recordings/`. Pending cleanup and historical lab objects count toward the same limit. See the runbook for an optional owner-controlled cap of up to `9500000000` bytes and provider headroom checks. [Cost and usage](docs/operations.md#cost-and-usage)
4. On the deployed `/app`, sign in as an authorized coach or admin and create a disposable draft in a category. Upload two compatible MP4s. To verify multiple parts under the DEV cap, use a file larger than 32 MiB. Interrupt an upload, reload, and select the same file using **Resume upload**. Check that the browser sends bytes only to private R2 and that only missing or incorrectly sized parts are sent again. Use **Preview video** to test native seeking and inspect the R2 range responses. Unfinished uploads expire after 24 hours without newly confirmed part progress. They reserve storage until provider cleanup is confirmed. A timed-out operation can retain a three-minute lease before retry is available.
5. Download the roster, recording references, and sample CSV from **Analysis notes → Import analysis**. Use the supplied membership UUIDs and map video references to available recordings. Preview valid and invalid rows, confirm the valid import, and add a manual note. Rename and reorder recordings. Verify the notes still point to their original timeline. Publish, verify visibility as assigned and unassigned players, then unpublish and verify new player reads and playback URL requests are denied. Previously issued R2 URLs may work until their 30-minute expiry or object deletion.
6. Explicitly delete the test recording or match. Check that its R2 object is gone and the reported capacity returns. If cleanup fails, retry from the item showing pending cleanup after correcting the cause. Check Worker `$workers.cpuTimeMs` for upload signing, completion and CSV preview/confirm, and use the [R2 diagnostic filters](#diagnose-a-failed-r2-upload) for storage errors.

### Enable Phase 4.1 on DEV

Run **GitHub Actions → Apply Supabase migrations** on `develop`, review the plan with **Apply** unchecked, then rerun with **Apply** checked. Verify `20261129110000` in both migration history columns. It installs the transactional move function and updates the import validation functions. Existing notes, assignments, import receipts and media carry forward with the current configuration.

### Prepare analysis CSV files

The header is `Video,Start,End,Players,Note`. Use UTF-8, optionally with a BOM. Quote fields that contain commas, double quotes or newlines and double internal quotes. Enter any non-empty label in **Video**, such as `First Half`, `Camera 1` or `GOPR0012.mp4`. Use the same label for rows that share a recording. Surrounding whitespace is trimmed and references are case-sensitive. Enter recording-relative times as `HH:MM:SS` or `HH:MM:SS.mmm` with an end later than the start and at or before the recording duration. Separate active membership UUIDs with semicolons, or enter `ALL` alone for every currently authorized player in the match category. Each import may contain 1–50 rows, up to 32 KiB with at most 20 recipients and 4,000 characters of feedback per row. Each match supports up to 24 recordings.

Select a CSV in **Import analysis** to see each video reference and its row count. Exact stable keys are selected automatically. You can override them or map several labels to the same available recording. Titles and filenames are displayed in the dropdown for you to choose. Select **Confirm video selection** after editing the choices, review the resolved recording titles and ranges, then select **Confirm and append notes**. Confirmation rechecks all rows and appends them in one transaction. If it times out, use **Retry confirmation** to submit the same CSV, mappings and import ID.

To move existing notes, apply **Filter by video**, select individual notes or **Select all visible notes**, then choose an available target and select **Change video**. This selects across the notes already loaded, with a limit of 500 per move. Use **More notes** to load another page or narrow the filters for a smaller batch. When a range exceeds the target duration, the app lists the affected notes and leaves the entire selection where it is. Moving notes preserves their text, times and audience assignments. You can also change the recording in **Edit note**, including after publication. Unpublish before adding or deleting recording files.

## Verify Phase 5 on DEV

1. In GitHub Actions, run **Apply Supabase migrations** on `develop`. Review the plan with **Apply** unchecked, then rerun with it checked. Verify `20261129120000` on both sides of the migration history and apply `20261129110000` if it is pending. The Phase 5 migration adds a database function for atomic note deletion. Use the existing Worker, Supabase project, private R2 bucket and CORS settings.
2. Create a disposable published match with two ordered, compatible MP4s. Add personal notes for two different players and a note for all players. As the first player, switch categories and verify the correct match list and score. Open the match and verify that only the first player's notes and the shared note appear. In DevTools **Network**, clear the log and disable the cache. Opening the match should request playback only for the first available highlight, show its note, and stay paused at the highlight start. Verify that a draft or a direct link outside the account's category is denied.
3. Choose **Watch match**. Verify the video order, full-length seeking, note markers, jumps from notes, speed, sound and automatic transition at the end. Choose **Watch my highlights** and select a late note. Verify the start and pause at its end, then use the note navigation chevrons to review a note on another recording. During playback, pause, skip in both directions, select another note, and switch modes while a video is loading. Verify playback follows the latest choice. If autoplay is blocked, use **Play**.
4. On desktop, wheel-zoom around the pointer and drag while zoomed. On real iPhone and Android devices, pinch and pan in portrait and landscape. Verify zoom stops at 4×, reset returns to 1×, and fullscreen or its expanded fallback retains the controls. Repeat from a coach's **Preview video**, switch videos in the preview, and close it. Check that zoom alone triggers no new signing request or source reload.
5. To test expiry, pause before the end of a video, set speed and zoom, wait beyond the signed URL's 30-minute life, then resume or seek beyond the buffer. Verify a new authorized URL and the previous position, speed, zoom and play/pause behavior as applicable. Repeat during an extended session with separated highlights. For denial, unpublish the match or remove the test player's category access during the pause, then wait for expiry and retry. Renewal should stop with an access message. Previously issued URLs may remain usable until expiry or object deletion.
6. Use a fast-start MP4 large enough that a partial review is measurable, ideally 80–150 MB within DEV quota. Add a short note near the end and another far earlier. Reload with cache disabled, clear **Network**, play those two notes, then leave the match. Filter the private R2 host and record browser, file size, requested byte offsets, response status and total transferred media bytes. Expect `Range` and `206 Partial Content` from R2 and a transferred total below the complete object size. Metadata, keyframes and browser buffering can add bytes around the selected interval. Repeat on real target browsers. Keep signed URLs out of screenshots or shared logs.
7. As a coach, filter analysis by video. Select individual or all visible notes, verify the count and mixed checkbox state, and cancel a delete confirmation. Confirm deletion of disposable notes on draft and published matches. Verify the videos and unselected notes remain, the counts refresh, and selections clear when filters change. Verify a player or an out-of-scope coach cannot delete notes.

Automated checks exercise real Chromium playback against a local Range server, auth and provider simulations, and PostgreSQL authorization and atomic deletion. In one throttled local run, two one-second highlights at 220 and 65 seconds used about 7 MB from an 87.7 MB fixture. For a larger local bandwidth check, supply an approximately four-minute fast-start H.264 MP4 via `PLAYBACK_RANGE_MP4` and run `npm run test:e2e -- tests/e2e/playback.spec.ts`. Live R2 transfer and physical-device results are recorded separately.

The Phase 5 navigation and layout follow-up ships with the regular Worker deployment. After deployment, reopen a match from another category, including an older bookmarked link. Verify that changing category returns to its match list. Try player highlights and a coach preview in portrait, landscape and fullscreen. The inline player uses normal page scrolling. Fullscreen puts compact controls over the footage and keeps an unobtrusive time display visible.

## Deploy and verify Phase 6 on DEV

1. Let the `develop` deployment workflow build the Worker. Run **Apply Supabase migrations** on `develop`, review the plan with **Apply** unchecked, then rerun with **Apply** checked. Verify versions `20261129130000` (lifecycle and accounting), `20261129140000` (scoped match and upload routes), `20261129150000` (DEV lab accounting), and `20261129160000` (authorized storage breakdown) in the resulting history. The feature is ready when both the Worker and migrations are current.
2. Keep the existing private `gamereview` bucket, scoped R2 credentials, Supabase project and CORS policy. Confirm **Workers & Pages → gamereview → Triggers** lists `7 * * * *` after deployment. The schedule uses UTC.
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

The dashboard separates bytes in available videos, active reservations and footage awaiting confirmed cleanup. DEV storage totals include historical lab objects and pending reservations. Category and match totals are limited to a user's authorized scope. The configured app budget covers tracked generations and reservations and is separate from Cloudflare billing. Keep unrelated objects outside the managed prefixes.

Each hourly Cron queues up to two expired matches and tries up to two queued generations, one expired permanent upload, one existing-object verification, and one expired upload from the former DEV lab. Lease time is three minutes. Failed automatic cleanup backs off for 15 minutes and is eligible on the next hourly run. A manual retry can proceed when the lease is clear. A multi-video backlog may take several hours. Staff can advance cleanup one generation per request. Pending bytes continue to count until deletion and absence are confirmed. An interrupted completion can recover a verified object without starting over. Periodic checks quarantine inconsistent tracked generations and leave the other recordings intact. Unknown bucket objects are left to the operator. Investigate unexpected keys, stale leases and provider errors using request IDs before changing bucket configuration or touching data.

The owner deferred separate manual Phase 6 acceptance. Browser and embedded database checks use simulated provider behavior.

## Deploy and verify Phase 8 on DEV

1. Use **Actions → Apply Supabase migrations → Run workflow** on `develop`. Review the plan with **Apply** unchecked, then run it with **Apply** enabled. Confirm **20261130000000**, **20261130001000**, **20261130002000** and DEV-only **20261130003000** are applied. Wait for that migration run and the Worker deploy to pass before using the new flows. Refresh open app tabs.
2. Keep `VIDEO_POC_LIMIT_BYTES` in the deployed Worker's **Settings → Variables and Secrets**. GitHub deploys with `--keep-vars` and supplies no conflicting cap. If you intend to enable 9.5 decimal GB and have provider headroom, set the Worker text variable to `9500000000`. Check the displayed cap after the next deploy. [Cost and usage](docs/operations.md#cost-and-usage)
3. Review the private bucket's incomplete multipart rule. The existing rule protects orphan uploads. For uploads that may run over seven days, edit the rule to 30 days from initiation and check for shorter overlapping rules. Use the same private bucket, CORS policy and credentials. [Multipart inactivity and R2](docs/operations.md#multipart-inactivity-and-the-r2-fallback)
4. Test with a disposable team/category as appropriate. Check zero, one and multiple accessible categories and links to previous matches. Under **Categories**, review dependencies and delete only a disposable empty category. Remove its matches through their own workflows first. The category action removes category assignments and keeps accounts and parent-team memberships.
5. Under **Members**, open **Bulk add players**. Paste one name per line or import `Name,Username,Password` CSV. Review rows, select categories, check usernames and explicitly choose **Assign existing player** where appropriate. Confirm valid rows and download newly created credentials promptly. The file contains initial passwords, so keep it private. Retry a temporary failure from the current preview to keep its attempt ID and password.
6. Confirm `/` redirects to `/app` with a normal login or route restoration. On physical Android Chrome and iOS Safari, try fullscreen from coach and player views in portrait and landscape. Check the persistent clock, hidden controls during play, pause and seek, pinch/pan and returning to the same position. The viewport fallback uses the space the browser provides.
7. Test an interrupted upload and restoration with a disposable MP4 larger than 32 MiB. Resume with the same original file and check the provider's confirmed parts. Compare quota before reservation, during cleanup and after confirmation. Check production behavior using a controlled test over more than 24 hours before relying on multi-day transfers. Review the Worker logs for elapsed time, CPU, and R2 errors. [Operational diagnostics](docs/operations.md#diagnose-and-recover)

## Recover or bootstrap the DEV configuration

Use these reference instructions for the existing live resources. Routine deployment uses the settings already in place.

### Supabase projects and initial owner

1. In Supabase, open the existing Free project. Restore it from its dashboard if it is paused.
2. In **Authentication → Sign In / Providers**, enable the email/password provider and disable new-user signup and anonymous sign-ins. In **Authentication → URL Configuration**, set **Site URL** to the corresponding `workers.dev` origin. Add only exact redirect URLs if a later flow needs them. The operator creates confirmed users through the trusted dashboard or server Admin API. This avoids needing custom SMTP for initial provisioning.
3. Choose **Connect → Session pooler**. Copy the PostgreSQL connection string, substitute its database password with reserved URI characters percent-encoded, and require TLS with `sslmode=verify-full`. Store the connection string in the GitHub Actions secret `SUPABASE_DEV_DB_URL`. Use port 5432 in the session pooler connection supplied by the dashboard. The runtime Worker does not use the migration URL.
4. In GitHub **Actions → Apply Supabase migrations**, choose `develop`. Run the plan with **Apply** unchecked, then run with **Apply** checked after reviewing it. Apply and verify DEV first. The workflow uses the Supabase CLI to maintain migration history and prints the applied versions. The first migration should list `20261127000000` locally and remotely. Keep migrations compatible with the currently deployed code.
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
   commit;

   select team_id, user_id, role, active from public.team_memberships
   where team_id = '<team-uuid>'::uuid and user_id = '<auth-user-uuid>'::uuid;
   ```

   Verify the selected membership is active and `admin`. Sign in and create the first category from the empty state. Use a new UUID for a new team and escape SQL text values by doubling any single quotes. Keep initial passwords in a secure credential manager and use a private channel to share login details.

### Private R2 buckets

1. In Cloudflare **R2 Object Storage**, open the existing private Standard bucket `gamereview`. Keep public development URLs and custom domains disabled.
2. In R2 **Manage API tokens**, use **Object Read & Write** S3 credentials scoped to `gamereview`. Rotate them if they are compromised. Retain the S3 account endpoint, bucket name, access key ID and secret access key securely. The app deployment token serves a separate purpose.
3. In the bucket's **Settings → CORS Policy**, use the exact live DEV origin. Preserve the request and response headers required for direct uploads, playback and note clip extraction.

   ```json
   [
     {
       "AllowedOrigins": ["https://gamereview.sportsfusion.workers.dev"],
       "AllowedMethods": ["GET", "HEAD", "PUT"],
       "AllowedHeaders": ["Content-Type", "Range"],
       "ExposeHeaders": ["ETag", "Accept-Ranges", "Content-Range", "Content-Length"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

4. Under **Object Lifecycle Rules**, review **Abort incomplete multipart uploads**. The default fallback is seven days from initiation. Keep a finite fallback and use the documented 30-day setting if uploads may cross seven days. App sessions qualify for hourly cleanup after 24 hours without newly confirmed part progress and after active grant protection ends. Manual cancellation also verifies provider cleanup before releasing capacity. Check storage and operations in the R2 dashboard and monitor account billing and any available usage alerts. R2 measures account-wide GB-month and operations. Keep test clips small and remove them after testing. Use the runbook to check provider usage before adjusting the cap. [Multipart configuration](docs/operations.md#multipart-inactivity-and-the-r2-fallback)

### Runtime settings for later phases

Set Worker secrets as encrypted values on the exact Worker. Use the DEV recording storage settings above. Use names from the implementation when activating later integrations.

| Phase | Non-secret Worker config | Worker secrets |
| --- | --- | --- |
| Foundation | `APP_ENV` and `WORKER_VERSION` are set by Wrangler | None |
| Retention | Cron schedule and bounded cleanup settings scoped to each Worker | Use the same environment's existing Worker secrets |

Use the Supabase project's **Settings → API Keys** for the publishable and server secret keys. Keep the server key and R2 signing credentials on the Worker. R2 operations will use the S3 endpoint. Wrangler declares the hourly cleanup schedules. Inspect **Triggers** after deployment to confirm the schedule for the deployed environment.

## Operational readiness

- Run reusable credential-free fixture or intentionally bounded DEV smoke scenarios. [Load testing](docs/load-testing.md)
- Measure native byte-range playback and review confirmed results and live checks still pending. [Phase 7 performance report](docs/phase7-performance.md)
- Monitor provider usage, investigate failures and back up PostgreSQL, Auth data and original footage. [Live DEV operations](docs/operations.md)
- Review outstanding physical-device and live multipart acceptance. [Phase 8 backlog](docs/phase8-backlog.md)
