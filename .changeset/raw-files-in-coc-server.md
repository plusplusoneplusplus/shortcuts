---
"@plusplusoneplusplus/coc-native": patch
---

coc-server sends the files that a browser loads by address (`/api/raw`: images, downloads, note attachments, project files, artifacts) with `COC_SERVICE_OWNER_FILE_SERVICE=server` and `COC_STORE_OWNER_SQLITE=server`, and answers browsers' preflights with `COC_STORE_OWNER_WEB_PAGES=server`. Off by default.
