---
"@plusplusoneplusplus/coc-api": patch
"@plusplusoneplusplus/coc-dashboard": patch
"@plusplusoneplusplus/coc-native": patch
---

Connect cloud storage (OneDrive so far) under Settings > Accounts, and share an artifact with a link from its Share menu. HTML artifacts are shared as a PDF. Both show only on a server where sharing is set up. `ShareService` names storage providers by id instead of an enum, and `AnswerStorageSignIn` takes a code that a provider's page shows.
