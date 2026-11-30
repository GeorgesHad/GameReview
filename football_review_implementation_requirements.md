# Football Match Review — V1 implementation specification

**Status:** Approved functional scope; implementation-ready baseline  
**Audience:** AI coding agent / ChatGPT Work  
**Product name:** Football Match Review (working title)  
**Deployment target:** Cloudflare Workers, with existing DEV as the sole live environment and dormant PROD configuration
**Budget objective:** $0/month for initial personal use, within provider free allowances

## 1. Implementation brief

Build a responsive, private web application that lets football coaches upload match recordings and import timestamped feedback assigned to players. Players can watch the full recordings or review only their assigned highlights. The application initially serves one team, but its data model and authorization must support more than one team without a rewrite.

The coach already has the recordings locally and analyses them outside the application. The coach is responsible for supplying footage in the supported V1 playback format, including any necessary conversion of GoPro recordings before upload. Do not build a local note-generation tool, a video annotation editor, or a transcoding pipeline. Testing will use compatible sample videos and manually written CSV files.

Implement a small, maintainable modular monolith. Prefer standard libraries and straightforward code over unnecessary abstractions. The owner is a Java/Spring developer; keep the TypeScript backend easy to understand, debug and potentially replace with Spring Boot in the future.

**Implementation instructions for the coding agent:**

- Deliver working source code, database migrations, tests, deployment configuration, example fixtures, and a setup/operations README. Do not deliver only a design or pseudocode.
- Do not require the owner to run the application locally to test it. Make cloud-first testing a supported workflow; local development remains optional.
- Build in independently verifiable increments. Prioritize the video-upload/playback proof of concept before investing in UI polish.
- Do not claim that an external account, deployment, or live test has been completed unless it actually has. If credentials or accounts are missing, finish the code/configuration and document the remaining owner actions.
- Treat the chosen defaults in §17 as implementation decisions, not permission to expand the product. Report any material deviations or unverified provider capabilities.
- Never require credentials to be pasted into a chat or committed to a repository.

## 2. Scope and priorities

| Mandatory V1 | Optional / deferred |
|---|---|
| Private login and account management | Lower-quality video variants (optional follow-up) |
| Category-scoped players and coaches | Local notes-generation utility (separate future project) |
| Match management and multiple ordered recordings | Clip extraction / permanent highlight files |
| Original-quality, resumable direct uploads | HLS / adaptive bitrate / cloud transcoding |
| CSV import and manual correction of notes | Viewing history, progress tracking, analytics |
| Full video playback and timestamp seeking | Player replies/comments or notifications |
| Manual and automatic personal highlight playback | Academies, subscriptions, billing, self-service onboarding |
| Storage quota enforcement, manual/automatic archiving | Native iOS/Android apps |
| Restore original recordings without losing notes | Tactical drawing, live streaming, AI analysis |
| Existing live DEV, dormant PROD configuration and useful diagnostics | Enterprise infrastructure / microservices |

No public sign-up, no public videos, no requirement to view footage in the coach interface to create feedback. Coach playback may be available for verification, but must never be a prerequisite for publishing or editing notes.

## 3. Technology and deployment

| Layer | Selected technology |
|---|---|
| Frontend | React, TypeScript, Vite, Tailwind CSS |
| Web experience | Responsive mobile-first PWA; installable where supported |
| Backend | Hono on Cloudflare Workers, TypeScript |
| Application hosting | Cloudflare Workers with static assets; one origin/deployment per environment |
| Database | Supabase PostgreSQL, version-controlled SQL migrations |
| Authentication | Supabase Auth |
| Video storage | Private Cloudflare R2 buckets, S3-compatible API |
| Playback | Native HTML5 video, HTTP byte-range seeking |
| API | Standard REST/JSON, OpenAPI contract |
| Validation | Zod or equivalent runtime schemas |
| CSV | Established standards-compliant CSV parser |
| Testing | Vitest, Playwright, CI checks |
| Source control | Private GitHub repository |
| Deployment | GitHub + Cloudflare Workers Builds or CI-driven Wrangler deployment |
| Local video processing | Coach prepares compatible files externally (e.g. FFmpeg if necessary); not a V1 application dependency |

```mermaid
flowchart LR
  A[Coach browser] --> W[Cloudflare Worker: React assets + Hono API]
  P[Player browser] --> W
  W --> S[Supabase PostgreSQL + Auth]
  W -. authorizes and signs .-> R[(Private R2 bucket)]
  A == Direct multipart upload ==> R
  R == Direct range playback ==> P
```

The browser transfers video directly to/from R2. Hono authorizes, reserves storage, creates upload sessions, signs requests, validates completion, and manages metadata. Do not proxy the original video through the Worker or store footage in Supabase. Do not cache private video bytes in the PWA service worker.

Keep REST contracts, SQL migrations and domain models independent of the hosting framework. Organize backend code into routes/controllers, services, repositories and infrastructure adapters, with Cloudflare/Supabase-specific code concentrated at integration boundaries. Use a small number of abstractions where genuinely useful. No Hono-specific client RPC as a mandatory frontend dependency.

Suggested repository layout (adjust if needed):

```text
football-review/
  frontend/                  React routes, pages, components, API client
  backend/                   Hono routes, services, repositories, auth, storage
  shared/                    Framework-neutral schemas/contracts
  supabase/migrations/        SQL migrations and seed/test fixtures
  tests/                     Integration and browser tests
  docs/                      OpenAPI, setup, operations, design decisions
  .github/workflows/          CI/deployment checks
  wrangler configuration     DEV/PROD bindings and schedules
  README.md
```

## 4. Accounts, teams and authorization

### Roles and membership

- Each person has one global Auth identity and profile. A parent team represents an independent club or academy. Its categories (such as U-15, U-18 and Senior) contain the match and roster scopes.
- A person may have one membership per parent team and multiple category assignments. Roles live on the parent membership. Users select an active team and category when they have several options.
- **Players** can read published matches, recordings, and their own or category-wide feedback in assigned categories. They cannot see drafts, archived matches, another player's private feedback or any roster administration.
- **Coaches** manage players, matches, recordings, uploads, notes, CSV imports, publication and storage lifecycle actions within assigned categories. They cannot manage coaches, create categories or grant roles.
- **Admins** have access to all existing and future categories in their own parent team. They can create or edit categories, manage players and coaches, assign coaches to categories, and promote coaches to admin or demote other admins. They cannot act across independent parent teams.
- Internal user and parent membership UUIDs remain stable. Users do not maintain player codes or shirt numbers. Removing a category assignment preserves other assignments and historical notes. Disabling a parent membership ends new access to all its categories. Roster operations cannot change the actor's own authorization or category assignment. The last active admin is protected from removal and demotion, including concurrent changes.
- Team admins can remove players and regular coaches from their team after confirmation. Admin memberships are protected from deletion. Removal revokes team and category access, hides the member from the directory, and preserves the shared identity, other teams, and historical note assignments.
- The owner provisions independent teams and their first admins through controlled setup. New teams start without categories. No public team creation, global administration UI or academy hierarchy beyond categories is in scope.

### Account workflow

- Coaches create players in authorized categories. Admins can also create regular coaches, who can be assigned to multiple categories. Use the existing Supabase identity for assignments within the same organization. Linking an existing identity to an independent parent team requires explicit owner approval.
- Use case-insensitive globally unique usernames and passwords in the app, backed by Supabase Auth and the controlled provisioning flow. Keep internal addresses off app screens and roster APIs. Migrate existing accounts through a username alias so their Auth UUIDs and password hashes remain stable. Use the hosted six-character minimum without required character classes for creation, changes and resets. The operator or authorized coach provides initial credentials privately. No mandatory email flow, self-registration, external SMTP or MFA. Users can change their own password and personal display name.
- Roster names can be category-local. Account resets affect the global identity. Only an active player account created for the parent team, with no other parent membership and no active assignment outside the coach's access, can be reset by that coach. Shared and owner-linked accounts require self-service change or owner recovery. Passwords are never overwritten on account collisions.

- Only admins can search the full parent-team directory by display name or username and filter by role, category and active status. Coaches can search minimal information about active players from the same parent team to add them to a category they coach. Exclude active assignments to that category and allow reactivation of inactive assignments there. Other assignments, notes and matches remain scoped independently.
- Render navigation and roster controls only when the current user can use them. Keep server-side checks for direct requests to hidden routes.

### Security requirements

- Verify Supabase access tokens server-side using the supported SDK/JWKS or equivalent signature validation; check issuer, expiry, applicable audience and current user identity. Never trust a role, team ID or category ID supplied by the browser without authorization.
- Enforce active parent membership, role, category access, match visibility and note assignments on **every** applicable API, including list/detail, import, mutation, archive, restore, upload completion, and signed playback URL issuance.
- Use database constraints and team-consistent foreign keys or equivalent transactional checks to prevent cross-team and cross-category links. Prevent direct client-side access to protected data: configure RLS and grants accordingly; if a server-only privileged DB client is used, Hono must enforce all authorization because privileged keys can bypass RLS. Keep privileged credentials exclusively server-side.
- R2 buckets remain private. Sign short-lived object-specific URLs only after authorization. Do not expose R2 credentials. A signed URL is a bearer capability; an already issued URL may remain usable until it expires or the object is deleted. Do not promise instantaneous revocation or DRM.
- Use HTTPS, safe session handling, input validation and safe text rendering. Do not log credentials, tokens, full signed URLs, or private note contents. Treat imported text as data, not executable HTML. Avoid storing authenticated API responses in shared caches.

## 5. Match management

Each match belongs to one category within a parent team. Authorized coaches can create, list, edit, publish, archive, restore and permanently delete matches. Recordings, playback URL issuance, notes, imports and storage lifecycle operations inherit the match category.

Minimum metadata: opponent, match date, status, team ID and category ID. Support competition, result and home/away venue as optional metadata. Record creation/update timestamps and relevant publication/expiry metadata.

| State | Player access | Authorized coach access |
|---|---|---|
| Draft | No | Manage metadata, upload footage, import/edit notes |
| Published | Yes, within an assigned category | Manage, inspect and archive |
| Archived | No | Retained metadata, notes, video identities; restore or delete |
| Permanently deleted | No | No; remove associated data and files after confirmed cleanup |

A transient archiving/deleting/restoring state may be used internally for safe recovery. Publishing requires at least one completed, valid recording; zero notes are allowed. All intended recordings must be available before publishing. Notes can be edited after publication. Draft and archived data must never leak via player APIs.

## 6. Video organization and uploads

- Each match may contain any reasonable number of named, ordered recordings (e.g. first half, second half). Each recording has a permanent database ID, stable import key, title, display order, duration, original file size/name, checksum and storage status.
- Every note belongs to exactly one recording and uses a start/end timestamp relative to that recording's timeline. A note must not span two files; use separate notes if needed. Reordering recordings must not affect note associations.
- Coach selects files and initiates uploads within the app; no routine Cloudflare dashboard interaction.
- Preserve the exact bytes and quality of the file supplied by the coach. For V1, support browser-compatible MP4 with H.264 (AVC), 8-bit 4:2:0 video and AAC audio (or no audio); use a broadly compatible encoding profile/level. MP4 alone does not guarantee compatibility. Native H.265/HEVC GoPro recordings and other formats are not required to work in V1. The coach prepares compatible files externally before upload, if needed. Do not implement format conversion, automatic transcoding, or a separate codec-detection pipeline. Perform practical browser metadata/playability checks before upload where feasible and report unsupported files or playback failures clearly. Test seeking and playback on the target browsers. Recommend fast-start MP4 (metadata at the beginning) for externally prepared files. Notes must refer to the timeline of the actual file uploaded, and that exact prepared file must be kept locally for checksum-based restoration.
- Support multi-gigabyte files, including files above the single-upload limit. Implement multipart uploads with progress, retry of failed parts, cancellation and resume (including a page reload/file re-selection where practical; verify re-selected file identity). Do not read an entire multi-GB file into RAM.
- Use presigned, short-lived S3-compatible multipart `UploadPart` requests scoped to a server-created upload session and object key; verify current R2 support for the exact signing flow. The backend initiates/completes/aborts the session, validates ownership, reconciles listed parts/ETags and verifies final object size. Do not assume a multipart ETag is a whole-file SHA-256.
- Configure R2 CORS narrowly for DEV/PROD app origins and necessary methods, request headers and exposed response headers (including ETag for multipart). Browser receives no storage access keys.
- Upload session state persists in the database; record intended size, expected digest, team, target recording, object key, provider upload ID, expiry and status. Use unique object keys for upload attempts, not user-supplied paths. Treat initiation/completion retries idempotently. Expire sessions after 24 hours without a newly confirmed provider part. Protect active signed part transfers and reconcile interrupted responses before cleanup. Keep a finite R2 lifecycle fallback measured from initiation.
- Before making an object available, verify it belongs to the expected session, has the expected size, and has usable media metadata. If verification fails, keep it inaccessible, report the failure and clean it up. Handle DB/R2 failures without losing existing records or leaking untracked objects.

### Optional quality variants

V1 needs only original-quality playback. Do not delay the release for 720p/480p variants. Keep logical recording identity separate from the physical storage key so variants can be added later without changing note references. Future variants must share the same timeline and count toward quota. Video conversion may be considered later either within the application or as part of the separate local notes-generation tool; neither option is in V1. No automatic or cloud transcoding in V1.

## 7. CSV import and note management

The local notes-generation tool does not exist and is not part of this project. Use manually generated CSV fixtures with compatible sample videos for development and testing.

### V1 CSV contract

Choose any non-empty video reference when preparing the CSV. The examples use arbitrary labels and fixture membership UUIDs. The recording reference export remains available for authors who prefer stable match-local keys.

```csv
Video,Start,End,Players,Note
First Half,00:00:12,00:00:22,ab000000-1234-4000-8000-000000000006;ab000000-1234-4000-8000-000000000008,"Close the passing lane"
First Half,00:00:30,00:00:45,ab000000-1234-4000-8000-000000000010,"Scan before receiving, then turn"
GOPR0012.mp4,00:00:05,00:00:15,ALL,"Good collective press"
```

- `Video`: non-empty text after trimming surrounding whitespace. References are case-sensitive. An exact stable key resolves automatically to an available match recording. Coaches can override the choice and map several references to the same recording.
- `Start`, `End`: recording-relative `HH:MM:SS` with optional milliseconds (`.mmm`); normalize to integer milliseconds. Validate `0 <= start < end <= duration` using an explicitly documented small tolerance only if necessary for browser media metadata.
- `Players`: semicolon-separated stable player membership UUIDs, or `ALL` alone for category-wide feedback. The category roster export supplies the display name, username and stable membership UUID. Reject unknown, duplicate (or normalize duplicates consistently), inactive, or out-of-category references.
- `Note`: non-empty plain text, with a documented reasonable length cap. Support UTF-8, optional BOM, CRLF/LF, quoted fields and embedded commas/newlines using a real CSV parser.
- Treat `ALL` as a category-wide visibility flag. Only players with current access to the match category can read it, even if their membership was added after import. Explicit assignments remain attached to the original membership.

### Import UX and behavior

1. Coach selects a match and a CSV file through the app.
2. Show each distinct video reference and its row count. The coach chooses from available recordings in the match and resolves all references before confirmation. Display the resolved recording title, player references and row-specific errors. Validate timestamps against the chosen recording. Titles and filenames can guide the choice, and only exact stable keys are selected automatically.
3. Coach confirms import. Repeat authoritative validation on the server. Commit all rows and their assignments atomically (or reject the entire import). Use a bounded file/row limit appropriate to a team and Worker CPU budget; report the limits in the UI and documentation.
4. Guard against repeated submission/network retry creating duplicate notes, e.g. an idempotency key scoped to the match/import. Do not silently overwrite existing notes. Default import behavior: append; replacement, if ever implemented, must be explicit and confirmed.
5. Coach can create, edit and delete individual notes and assignments manually, without streaming video. Players are read-only.
6. Staff may select individual notes or all visible filtered notes and move them to an available recording in the same match. Apply each move to the whole selection atomically. Preserve note IDs, start and end times, text and audience assignments. Return every selected note whose range exceeds the target duration and make no changes in that case. The individual note editor supports the same recording change.

Do not store the CSV as the live source of truth. Store normalized notes/assignments in PostgreSQL. No need to retain original CSV files in cloud storage after successful import. Phase 4 uses server-side preview and confirmation, with up to 32 KiB and 50 rows per import, up to 20 recipients per row, and 4,000 characters of feedback per note. The confirmation receipt is match-scoped and rejects reuse of its ID with different CSV content or mapping choices. Store only the resolved internal recording ID on each note.

## 8. Player experience

The application should be easy to use on a mobile browser and desktop. Prioritize readability, simple navigation, touch targets, responsive layouts, accessible labels, loading/empty/error states and mobile fullscreen playback.

### Navigation and pages

- Login and password change.
- Team selection only when necessary.
- Player match library: published matches only, date/opponent/result and available recordings; optionally display assigned note counts, **not** viewed/unviewed counts.
- Match detail: ordered recording selector, native playback controls, personal note list and timestamp markers.
- Coach area: roster, matches, upload/import, note management, archive/restore and storage usage.

### Playback modes

| Mode | Behavior |
|---|---|
| Full match | Play any recording and seek freely; show only the player's authorized note markers and notes. |
| Manual highlights | Selecting a note seeks to its start, plays the interval and pauses at the end (or remains paused until explicit play if the browser requires a user gesture). |
| Automatic highlights | Play the authorized notes in recording order and start-time order; jump to the next interval and switch recordings when needed; stop at the final highlight. |

- Allow switching modes and selecting another note at any point. Handle playback cancellation, seeking, browser autoplay restrictions, metadata loading, buffering, expired URLs and playback failures. Use appropriate event handling for end boundaries; avoid timers alone that drift during buffering.
- For overlapping highlights, keep individual notes visible; deterministic sequential playback is acceptable even if part of the footage repeats. No physical clip extraction or merging required.
- Load match/recording metadata and authorized notes without loading the entire video. A highlights list must be usable without initiating a video request. Use `preload="none"` or an equivalent strategy until selection; request signed URLs as needed.
- Seek using native video playback over HTTP Range (`206 Partial Content` where requested); test on actual browser/device targets. Browsers may fetch metadata, keyframe-aligned data, or extra buffering: do not claim that exactly the timestamp interval's bytes are fetched.
- Signed playback URLs must have sufficient validity for normal viewing, plus renewal/retry logic for expired URLs (preserve current recording/time/mode where possible). Do not provide permanent public URLs.
- No persistent viewing tracking, watched markers, engagement analytics, responses, comments or player editing. A transient current playback state is fine.

## 9. Storage, retention and restoration

### Quota and accounting

The free R2 Standard allowance is an account-wide monthly storage/operations allowance, not a hard provider-enforced storage ceiling or a lifetime upload limit. All buckets in the Cloudflare account share it. DEV is the sole live environment. The aim is to rotate recordings, retaining notes separately; originals must remain backed up locally by the coach.

- Display used, reserved and available capacity; use actual byte units consistently (decimal GB for provider budget; label GiB explicitly if displayed).
- Enforce one conservative environment-wide storage cap for permanent videos, the DEV lab, restorations and pending cleanup. Preserve the existing DEV cap on deployment. The default is 250,000,000 bytes. The owner may set `VIDEO_POC_LIMIT_BYTES` to up to 9,500,000,000 bytes after checking account-wide usage and the applicable allowance.
- Reserve declared upload bytes transactionally before issuing upload authority; account for concurrent uploads and incomplete multipart sessions. Verify actual part/object sizes; reject/clean up oversized or invalid uploads. Where provider signing supports it, bind the expected part length/checksum. A browser declaration by itself is not a hard provider-side byte limit.
- Include all stored objects and active reservations (no double counting of completed bytes already reserved). Reconcile known generations and multipart state in bounded batches. Keep uncertain generations accounted for and verify provider cleanup before admitting new capacity. Leave unidentified bucket objects for operator review.
- Shared team usage may be displayed per team, but one overall environment cap must govern all teams. Do not promise each team a separate 10 GB free allocation.
- No automatic paid upgrade. Application controls reduce risk but cannot guarantee zero R2 charges (out-of-band uploads, orphaned parts, request volume and other account usage can affect billing). Document how the owner checks provider usage and configures available billing alerts.

### Manual and automatic archiving

- Coach can archive a match manually or select a retention period at publication (manual-only by default, or 7, 14 or 30 days).
- Store an absolute expiry timestamp in UTC. Staff can change or cancel future expiry while the match is published. Expired matches are hidden immediately. Use a Cloudflare scheduled Worker/Cron Trigger for bounded hourly processing; no separate background server. Make work bounded and retryable.
- Archiving immediately removes player access and deletes the R2 video objects; keep match, recording identities, original file metadata/checksum, notes and assignments. Mark cleanup failures visibly and retry. Do not release storage accounting until deletion has been confirmed.
- Archived matches are accessible only to coaches. Players must not see archived notes or recordings in lists or direct API requests.
- Permanent match deletion is a separate, explicitly confirmed action that removes its footage and associated records, with recoverable cleanup handling. Do not confuse archive with hard deletion.

### Restore workflow

1. Coach opens an archived match and selects a specific existing recording to restore (e.g. recording ID 104 / H1).
2. Coach selects the original local file. Compare original size and SHA-256 digest; name may differ. Calculate digest incrementally in a browser worker or suitable streaming library to avoid buffering the whole file. Show hashing progress when possible.
3. If the file does not match, reject the restore. V1 does not support replacing a recording with a trimmed, re-encoded or otherwise different file, even if its duration appears identical.
4. Upload using the standard resumable flow, under a new physical object key or generation. Preserve the original database recording ID, import key, note references and order. Verify completed object metadata before committing availability.
5. Restore required recordings individually and keep the match hidden from players until a coach explicitly republishes it. Staff can cancel a partial restore and remove its footage while retaining analysis. Choose a fresh retention period on republication.

Client-computed hashes are a correctness check for trusted coach workflows, not proof against a malicious uploader. Verify provider-supported checksum semantics before relying on them; where full-object integrity cannot be independently checked within the free architecture, document that limitation instead of pretending it has been verified server-side. Do not hash GB-sized files inside a Worker.

## 10. Conceptual database model

Use PostgreSQL with version-controlled migrations, foreign keys, uniqueness/check constraints and indexes. UUIDs or equivalent immutable identifiers are suitable. The following is a baseline, not a prescribed final DDL.

| Table | Key fields / responsibility |
|---|---|
| `profiles` | `user_id` (Auth identity), display name, timestamps |
| `teams` | `id`, name, active status |
| `team_memberships` | Stable `id`, `team_id`, `user_id`, role, active; unique team/user |
| `categories` | `id`, `team_id`, name unique within the team |
| `category_memberships` | Team-consistent category and parent membership IDs; active status and optional category display name |
| `matches` | `id`, `team_id`, `category_id`, opponent, match date, optional metadata, status, published/expiry timestamps |
| `videos` | `id`, `match_id`, stable import key, title, order, duration_ms, original filename/size/SHA-256, nullable current object key, availability status |
| `notes` | `id`, `video_id`, start_ms, end_ms, feedback, audience (assigned/category-wide), timestamps |
| `note_assignments` | `note_id`, `membership_id`; unique pair, category membership required when assigning; retain historical references |
| `upload_sessions` | target recording/team, provider upload ID, object key, reserved bytes, expected digest, session state/expiry, completion metadata |

Small supporting structures for quota reservations/import idempotency/cleanup are allowed where necessary. No viewing-progress table. Future video variants may use a separate `video_assets` table; do not require that feature now.

```mermaid
erDiagram
  PROFILES ||--o{ TEAM_MEMBERSHIPS : joins
  TEAMS ||--o{ TEAM_MEMBERSHIPS : has
  TEAMS ||--o{ CATEGORIES : owns
  CATEGORIES ||--o{ CATEGORY_MEMBERSHIPS : assigns
  TEAM_MEMBERSHIPS ||--o{ CATEGORY_MEMBERSHIPS : joins
  CATEGORIES ||--o{ MATCHES : contains
  MATCHES ||--o{ VIDEOS : contains
  VIDEOS ||--o{ NOTES : anchors
  NOTES ||--o{ NOTE_ASSIGNMENTS : targets
  TEAM_MEMBERSHIPS ||--o{ NOTE_ASSIGNMENTS : receives
  VIDEOS ||--o{ UPLOAD_SESSIONS : uploads
```

Keep original recording metadata after deleting its object. Use explicit transactional boundaries for note imports, reservations and state transitions. Database and R2 operations are not one atomic transaction; design compensating/reconciliation behavior. Index common team/match lists and assignment lookups. Preserve notes indefinitely unless an coach explicitly deletes them or their match.

## 11. REST API and error conventions

Use a documented `/api/v1` namespace and ordinary JSON/HTTP contracts. Example resource groups (exact paths may be refined in OpenAPI):

| Resource | Operations |
|---|---|
| `/me`, `/teams` | Current profile, authorized memberships/team selection |
| `/teams/{teamId}/members` | Elevated-coach directory and team role/membership administration |
| `/teams/{teamId}/categories` | Category management and scoped rosters |
| `/teams/{teamId}/matches` | List/create/read/edit; publish/archive/restore/delete actions |
| Match recordings | Add/name/reorder recordings; playback authorization; initiate restoration |
| Upload sessions | Initiate, sign parts, resume/list parts, complete, abort |
| Match notes | Authorized list, coach CRUD, bulk deletion and bulk recording changes, CSV mapping/preview/commit |
| Storage | Environment/team usage, reserved capacity, coach cleanup status |
| Health/version | Minimal deployment identification and health; no secrets |

- Use predictable status codes (`401`, `403`/`404`, `409`, `422`, `429`, appropriate 5xx), structured error codes and request IDs. Return actionable messages without exposing stack traces or secrets to players.
- Pagination/limits where needed, deterministic ordering, strict input validation and safe database queries. Use UTC for system timestamps and separate match date from recording offsets.
- Document actual API shapes and generate or maintain a framework-independent OpenAPI specification. Do not couple React to storage keys or database row layouts unnecessarily.

## 12. PWA and interface direction

- Mobile-first, clean, practical football-themed design. Desktop coach screens should also be comfortable for uploading files and importing CSVs.
- PWA manifest, icons, and installability where supported; safe static-shell caching if a service worker is used. No offline footage downloads or offline private-data support. Never cache signed media URLs, credentials or private API payloads in persistent service-worker caches.
- Provide clear states for login, no team, empty matches, draft, published, archived, upload progress/hash calculation, validation errors, expired playback links, network interruption, quota full and cleanup failure.
- No coach video-analysis editor. Basic playback for verification is allowed but not mandatory for administrative workflows.

## 13. Live DEV and owner setup

- Use the existing DEV Worker, URL, Supabase project and private R2 bucket as the sole live environment. Preserve the unused PROD configuration for dry runs and future decisions.
- Configure GitHub CI to install locked dependencies and run lint, type checks, unit, integration and browser tests, the production build and Worker dry runs. Push directly to `develop`. After checks pass, deploy the same revision to DEV and smoke test the revision and frontend shell.
- Document rollback and database migration compatibility. Worker rollback changes the application revision. Database rollback or recovery is a separate owner operation.
- Use dedicated test accounts and disposable fixtures. Keep uploaded test files bounded. Run paced load testing separately from deployment. Keep hosted tests explicitly authorized and bounded. Check actual CPU in Cloudflare and provider usage in the relevant dashboards.

- Owner accounts: GitHub, Cloudflare (Workers and R2 with billing activation/payment method as required), Supabase. No Render, VPS, paid domain or app-store account required. Use default HTTPS `workers.dev` URLs initially.
- Provide a precise setup guide for creating projects/buckets, account-scoped R2 credentials, CORS, Supabase Auth settings, SQL migrations, initial team/admin, GitHub integration, Worker bindings, secrets, cron and deployments. Include `.env.example` or documented names without real values.
- Use least-privilege credentials. Supabase public/publishable config may be exposed as intended; server secret/service-role credentials and R2 signing keys must never be included in frontend assets.
- Verify provider quotas and current APIs at implementation/deployment time. Planning assumptions: Workers Free has 100,000 dynamic requests/day, 10 ms CPU per invocation and 128 MB memory, with free static asset requests; R2 Standard free usage includes 10 GB-month, 1M Class A/10M Class B requests and no internet egress fee; Supabase Free includes two active projects and 500 MB DB quota per project, with separate bandwidth/auth limits. Free projects may pause after inactivity. These figures are not guaranteed future entitlements.
- Keep periodic DB exports (including needed Auth/account recovery considerations) and original files under owner control. No paid backup service required; document the manual recovery/export process. Notes are valuable even when footage is deleted.

## 14. Reliability and observability

- Use structured logs with request IDs, route/action, status, elapsed wall time where available and safe error classifications. Sample ordinary success logs and omit credentials, tokens, full signed URLs, notes and raw provider bodies.
- Distinguish auth, validation, quota, upload, R2, DB, CSV and playback failures. Provide actionable client errors and retry controls where appropriate.
- Do not consume Worker CPU processing large video bytes or calculating whole-file hashes. Bound CSV imports, scheduled cleanup batches and request workloads; avoid N+1 database queries. Test against actual free-plan CPU limits, including auth/signing and import routes; network wait is different from CPU time.
- Ensure upload retry, partial cleanup, concurrent reservations and archive/restore operations behave predictably after interrupted network requests or transient failures. Use idempotency and explicit lifecycle states, not assumptions about exactly-once execution.
- Document how to view Worker logs, inspect failed imports/uploads, check storage and identify the deployed commit/version. Local breakpoint debugging is optional, not a release prerequisite.

## 15. Acceptance tests / definition of done

| ID | Acceptance scenario | Expected result |
|---|---|---|
| A01 | Login with valid/invalid credentials; change password | Valid access; clear failure; password update works |
| A02 | Player or coach manipulates team or category IDs | Cross-team and unauthorized cross-category requests denied, including signing URLs and note import/assignment |
| A03 | Player requests another player's private note or draft/archived match | Denied; list responses do not leak it |
| A04 | Coach creates match with two named recordings, then reorders them | Stable IDs/import keys and note references remain unchanged |
| A05 | Direct multipart upload with interrupted part and reload/reselection | Progress; only needed parts retransmitted; successful completion and original quality |
| A06 | Two concurrent upload requests exceed shared environment cap | Transactional reservation prevents overcommit; expired/aborted parts cleaned up |
| A07 | Valid CSV with multiple players, ALL and quoted text | Normalized data and correct visibility |
| A08 | Invalid CSV (unknown player, unresolved video reference, time outside mapped recording duration, malformed row) | Row-specific errors and no partial commit |
| A09 | Import confirmation retried after network interruption | No duplicate records from same operation |
| A10 | Player opens highlights list without choosing footage | Metadata/notes load; no large video transfer |
| A11 | Player selects late timestamp in supported H.264 MP4 | Range-seek works without downloading the entire file; uploaded bytes/quality unchanged |
| A12 | Manual and automatic highlight modes, including cross-recording transition | Correct starts/ends, ordering, stop at last, no persisted progress |
| A13 | Signed URL expires during/after viewing | Reauthorize/recover where allowed; unauthorized refresh denied |
| A14 | Archive manually and via expiry | Match hidden from players; files removed; notes and logical recordings retained |
| A15 | Archive deletion interrupted; retry | No accidental data loss or falsely released quota; eventual cleanup |
| A16 | Restore exact file with changed filename; try wrong/edited file | Exact digest accepted; mismatch rejected; original IDs/notes unchanged; explicit republish |
| A17 | Permanently delete match | Explicit confirmation; associated objects and data cleaned up safely |
| A18 | Coach operates with multiple team and category memberships | Correct selected team and isolated privileges; no cross-team account takeover |
| A19 | Deactivate a category or team membership | New protected access/URL issuance denied; historical note association preserved |
| A20 | DEV deployment and smoke test | Real cloud URLs, isolated test data, health/version and safe logs |
| A21 | Mobile Safari/Chrome and desktop browser playback of supported MP4; unsupported media failure | Usable responsive UI; correct seeks, fullscreen, autoplay fallback and recovery; clear unsupported-media error when detected, no conversion |
| A22 | Application build/CI from clean checkout | Reproducible build, tests, migrations and deployment guide |
| A23 | Coach maps several CSV references and moves filtered notes to another recording | Exact stable keys can be overridden. Times, audience and identities survive valid moves. A duration conflict rejects the entire move. |

Run authorization tests for both valid and invalid paths. Mocking R2 alone is not sufficient for declaring video features working. Confirm real DEV multipart, Range behavior, signed URL/CORS behavior, upload cleanup, CPU limits, and browser compatibility when external accounts are ready. Mark unavailable live/device tests explicitly as pending rather than successful.

## 16. Suggested implementation order

1. **Foundation:** repo, React/Hono shell, contracts, migrations, CI, DEV/PROD configs, seed fixtures, setup README.
2. **Vertical video proof of concept:** authenticated team-scoped match/recording, private R2 multipart upload, seekable browser playback, deletion and quota cleanup. Verify actual cloud behavior before expanding. Accounts and initial owner setup may be necessary for this live gate.
3. **Accounts and clubs:** establish parent teams, categories, role enforcement and roster management.
4. **Matches and analysis:** manage category matches, ordered recordings and draft/publication. CSV fixture/template, preview/validation, import, manual edit/delete, player assignment visibility.
   - **Phase 4.1, flexible video mapping and note reassignment:** map external CSV references to existing recordings and move notes with atomic validation.
5. **Player playback:** full match, manual/auto highlights, cross-video transitions, URL renewal, mobile/PWA polish.
6. **Retention/restoration:** quota reconciliation, archive cron, restore with stable IDs/checksum, failure recovery.
7. **Operational readiness:** bounded load scenarios, regression coverage, safe logs, DEV cost monitoring, recovery and a performance report. Track actual Worker CPU, live R2 range traffic and physical-device acceptance separately.

Each milestone must build and have clear tests. No need to build optional features before V1 acceptance.

## 17. Decisions made for implementation vs. open items

The user explicitly confirmed multiple recordings, both highlight modes, no viewing tracking, archived matches visible only to authorized coaches, read-only player feedback, manual and automatic retention, app-based direct upload, stable recording identity/checksum restoration, team membership modeling, Hono/Cloudflare/Supabase, and cloud-first development. The user also confirmed a compatible-format-only V1: the coach supplies prepared footage, with no conversion feature in the app or local tool at this stage.

The following are practical implementation defaults selected to remove ambiguity, not independently approved product requirements:

- Working app name and visual theme; stable match-local recording keys and player membership UUIDs; sample CSV header/format.
- Username/password with coach provisioning and owner-managed shared-account recovery; no username-only login in this baseline.
- `ALL` means currently authorized match-category audience; notes are file-relative, one recording per note; append import with retry deduplication.
- Retention options never/7/14/30 days, manual-only default; restore all needed recordings and explicitly republish.
- Conservative DEV/PROD byte budgets, standard API version prefix, branch names, and exact database/API details.

Remaining implementation checks: current provider limits, supported presigned multipart/checksum semantics, actual Worker CPU usage, Supabase Auth provisioning configuration, media/browser compatibility, and real cloud validation. Future local note generation, format conversion (in the app or local tool), and lower-quality video workflows are intentionally unresolved and excluded from mandatory V1.

**Final instruction:** Build the agreed product without broadening its scope. Prefer a smaller working, tested implementation over speculative features. Provide a clear summary of completed work, tests actually executed, unresolved issues, and owner setup/deployment actions.

## 18. Phase 5 player playback additions

- Support zoom and pan in the video viewport. Use mouse-wheel zoom and click-and-drag panning on desktop, and pinch-to-zoom and touch panning on mobile.
- Provide controls to reset zoom and change playback speed.
- Apply zoom and pan in the browser. These controls must not increase video bandwidth or storage usage.
- Opening personal notes must not initialize a video source or download footage.
- Use HTTP Range Requests for highlight playback and minimize unnecessary buffering. Verify actual transfer sizes on large recordings, including seeks beyond buffered regions and transitions between highlights.

- The player begins with the authorized notes and video metadata. Explicitly choose **Watch match**, a video or a highlight to request footage. The shared native player handles coach previews, player speed from 0.25× to 2×, 1× to 4× zoom and fullscreen or an expanded view.
- Order the highlight queue by video order, start timestamp and stable note identity. Allow pause, replay and next or previous highlight. Stop a superseded selection when a mode or note changes.
- Renew playback authorization through the existing scoped endpoint. Preserve the current clip, position, speed and view during renewal when the browser supports it. Stop after an authorization denial.
- Staff can delete selected visible notes from draft or published matches with explicit confirmation. Reject the entire selection if any note is outside the match or cannot be deleted. Preserve videos and unselected notes.

## 19. Phase 7 operational readiness

- Keep deploy and database workflows scoped to existing live DEV and retain the dormant PROD configuration. Keep load testing outside the deployment job.
- Exercise authentication, player review, coach analysis, bounded upload and reservation contention, and foreground traffic during private scheduled maintenance. Record request count, throughput, status, error and timeout rates and latency percentiles. Distinguish client timing from Worker CPU and simulated providers from live results.
- Verify lazy playback and native Range transfer using a large synthetic MP4 locally. Keep live provider and physical-device measurements pending until executed.
- Document free-plan usage, safe diagnostics, branch and deployment revision, manual SQL and Auth backups and recovery using exact original MP4s.

## 20. Phase 8 quality of life

- Restore an authorized category remembered per account and team. Select the sole authorized category automatically and show a chooser for multiple candidates without a valid preference. Existing General categories follow ordinary category rules.
- Let parent-team admins remove an empty category and its assignments in one transaction. A retained match of any state, including unfinished media operations, prevents removal.
- Preview up to 30 pasted or CSV player rows, with editable names, usernames and initial passwords, before confirming. Process each row independently. Explicitly distinguish new Auth identities from existing player assignments to authorized categories. Keep credentials out of application tables and logs and export only confirmed new credentials from the current browser batch.
- Redirect `/` to `/app`. Keep public health minimal and use comparison against a known deploy tag in CI.
- Use shared, immersive fullscreen for coach and player playback. Overlay a collapsible toolbar, persistent time and exit access while preserving seek, zoom, pan, highlights and the current video transport.
- Use the shared inactivity and lease policy for new, restored and DEV lab multipart uploads. Keep the existing Worker dashboard variable as the single live cap.

## 21. Phase 9 member management, collaborative analysis and note downloads

This phase updates the earlier viewing-tracking and physical-clip scope for predefined published notes only.

- Use one Members screen for authorized staff with name, username, role and category filters. Keep full-team access and unassigned results admin-only. Preserve category-scoped management, existing account protections and the restricted player picker. Team admins may remove players and regular coaches. Admin memberships remain protected.
- Start manual and CSV notes as drafts unless staff choose immediate publication. Keep existing notes published and retain their IDs, recording links and assignments. Preserve distinct original creator and publishing staff identities where known. Allow authorized staff collaboration and transactional individual, selected or explicitly confirmed all-draft publication. Keep the parent match lifecycle independent.
- Store a player's first open of one accessible published note. Preserve it across edits, category assignment changes and restoration. Exclude drafts from player results and viewing counts. Staff can filter across note text, recording, player, publication and personal or aggregate viewing status, and inspect current recipient totals. The app does not collect duration, completion, seeking or other playback telemetry.
- Allow a player to prepare a standalone MP4 of a published note on their device using authorized direct R2 ranges. Copy compatible encoded samples with bounded resource use and disclose meaningful keyframe adjustments. Keep custom full-match clip selection and server-side clip processing out of scope.

## 22. Phase 9 Analysis Studio

Analysis Studio adds the local coaching workflow deferred in the original V1 scope. The Studio is part of the existing application and limited to staff and their authorized categories.

- Persist independent sessions, recording identities and positions, unfinished drafts, annotation history and private bookmarks in browser storage scoped to the signed-in account, team and category. Play local files through browser media URLs. Reselect and verify originals after reopening. Keep raw video out of browser persistence and cloud requests.
- Capture recording-relative ranges at shortcut invocation. Pause for keyboard-first recipient selection and feedback, then restore playback at the trigger point. Store first-class private bookmarks separately and keep them out of CSV and match submissions.
- Export compatible CSV parts within the existing import limits. For direct submission, map available match recordings, preview, explicitly confirm, and retain exact batch requests locally for idempotent retries. Submit as drafts and keep match publication separate. Preserve historical server notes when local annotations are edited or deleted.

- Retire the standalone DEV Video Lab and its endpoints. Keep match recording uploads, playback and restoration as the supported video workflows. Retain historical lab data for quota and safe cleanup.
