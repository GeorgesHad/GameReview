# Phase 8 — Quality of Life Improvements backlog

## Long-running and overnight uploads

Upload sessions currently expire 24 hours after creation. Replace fixed expiry with an inactivity deadline that can move forward after legitimate progress is confirmed. Apply the rule to new match uploads, restoration uploads and the DEV video lab.

- Use confirmed provider part progress to extend the deadline. Keep repeated requests without progress from extending it indefinitely.
- Protect active uploads and in-flight operations from scheduled cleanup. Preserve concurrency fences, the shared storage reservation, and existing recovery when a part or completion response is interrupted.
- Let a progressing upload continue across multiple days. Reclaim genuinely abandoned sessions and release capacity after provider cleanup is confirmed.
- Add multi-day tests for each upload path, including part progress, stale or duplicate progress, in-flight work, missed client responses and eventual cleanup. Test the interaction with the R2 incomplete-multipart lifecycle fallback before rolling out the change.

Deferred from Phase 7.
