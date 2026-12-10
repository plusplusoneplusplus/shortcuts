---
"@plusplusoneplusplus/coc": patch
---

Retire the `features.chatHistoryPaging` setting. Chat history always loads the latest turns first and pages older ones on scroll, and the Chat settings toggle is gone. Saved values are ignored. The server still advertises `chatHistoryPagingEnabled` so other dashboards can detect paging, and the dashboard falls back to full-history reads for older remote servers that don't advertise it.
