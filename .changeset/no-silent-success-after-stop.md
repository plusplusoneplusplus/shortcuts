---
"@plusplusoneplusplus/coc-agent-sdk": patch
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
"@plusplusoneplusplus/coc-shared": patch
"@plusplusoneplusplus/forge": patch
---

Messages sent after Stop are no longer lost or reported as done without a reply. Stop used to leave a cancel mark on the chat's own queue id, so the first message after Stop was dropped and the next one finished as completed with no reply. A Claude turn now counts as finished only if the Claude CLI took its prompt; if the turn ends without that, CoC sends the message once more by itself, and if that also fails the chat shows "Message not delivered" with Retry instead of a silent success. A follow-up cancelled before it starts leaves the chat Stopped. While a chat loads, the message box says "Loading conversation..." instead of "Session expired.".
