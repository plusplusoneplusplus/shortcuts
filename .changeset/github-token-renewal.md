---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": minor
---

GitHub sign-ins renew themselves before they expire, and their tokens move into the system's secret store (Keychain, Credential Manager, Secret Service). Headless Linux keeps them in `accounts-secrets.json`, and `COC_SECRET_STORE=file` does so anywhere. Existing sign-ins keep working. The device flow and token storage now come from auth-sdk.
