# Phase 8 — Quality of Life Improvements

## Implemented

- Category selection uses authorized account data and remembers explicit choices per account and team. Admins can create a first category and remove empty categories after reviewing dependencies.
- The roster and directory offer bulk player creation or explicit assignment of existing players. The preview and each submitted row are bounded. Confirmed new credentials can be exported once from the current browser panel.
- The root redirects to the team app. Fullscreen coach previews and player playback share the immersive controls and persistent timestamp.
- New uploads, restorations and the DEV lab use a 24-hour inactivity deadline. R2 confirms progress and the database counts each part number once. Scheduled cleanup protects active part grants and checks for missed provider confirmations.

## Pending acceptance

- Apply the Phase 8 forward migrations to DEV. Verify actual R2 multipart resume and scheduled cleanup on disposable data.
- Review the bucket's age-from-initiation fallback before testing an upload expected to span seven days or more. Keep a finite provider cleanup rule. [Live DEV operations](operations.md#multipart-inactivity-and-the-r2-fallback)
- Check native and viewport fullscreen on physical iOS Safari and Android Chrome in both orientations. Chromium emulation covers layout and gestures in CI. [DEV acceptance checklist](../README.md#deploy-and-verify-phase-8-on-dev)
