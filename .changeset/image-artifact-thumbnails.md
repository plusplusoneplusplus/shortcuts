---
"@plusplusoneplusplus/coc": patch
---

Image artifacts (PNG, JPEG, GIF, WebP) now show a real thumbnail, cropped from the top, in the Threads list, its "+N" popover, the project's Artifacts strip and the Artifacts page, loaded from the artifact's own server when the tile is on screen. The strip and page cards show the same thumbnail as thread rows for every kind. `GET /api/raw?root=artifact&thumb=1` serves images up to 2 MB with a per-revision ETag.
