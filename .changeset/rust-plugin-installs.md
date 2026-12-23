---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Installing, updating and removing plugins and marketplaces is now safe when the server and the `coc plugin` command do it at the same time: changes wait for each other instead of one undoing the other. With `COC_SERVICE_OWNER_EXTENSION_SERVICE=server`, `coc-server` makes these changes itself, and reads GitHub with the account chosen for the repo. The default stays Node.
