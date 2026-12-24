---
"@plusplusoneplusplus/coc-api": patch
"@plusplusoneplusplus/coc-native": patch
---

`ShareService`: connect personal and work OneDrive accounts, and share an artifact with a link, update the shared copy and stop sharing it. Needs a Microsoft app id in `COC_MICROSOFT_CLIENT_ID`, or a mock OneDrive (`cargo run -p mock-onedrive`) in `COC_ONEDRIVE_MOCK_URL`. The dashboard has no button for it yet.
