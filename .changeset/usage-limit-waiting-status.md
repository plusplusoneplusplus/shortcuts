---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-dashboard": minor
"@plusplusoneplusplus/coc-shared": minor
"@plusplusoneplusplus/coc-api": minor
---

A chat waiting out a provider usage limit now shows a calm "Waiting" status with "Retries at <time>" (in your time zone, with the date when not today) in the Inbox, Threads list, project card and Cmd+K, and is not counted as needing attention. In the chat only the retry banner shows. While the project chat waits, thread results are held and handed over together in the retry turn. A thread waiting for its own limit posts one display-only notice to its parent, without starting a turn; its real result still arrives after the retry. This also works for connected hosts. The project's own chat is named "<project> project chat".
