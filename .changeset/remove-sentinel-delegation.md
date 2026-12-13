---
"@plusplusoneplusplus/coc": minor
---

Remove the Sentinel-only delegation paths: the Teams/WhatsApp mode-prefix hand-off job, the Sentinel delegation enqueue wrapper, tracked `send_message` posts and remote result reviews (queued legacy ones are dropped). `'sentinel'` is no longer a chat mode type; stored `sentinel` values still normalize to Ask. Legacy Sentinel chats no longer get autopilot permissions in canvas extension sessions or generated-package publishing.
