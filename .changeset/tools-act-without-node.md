---
"@plusplusoneplusplus/coc-native": patch
---

coc-server without Node (off by default): a chat's agent can start threads in sandboxes, here and on other servers, message the chats of projects on this server and on others, write from a thread to the server its project is on, stop chats, start Ralph sessions, and ask for a repo on a card. Images that an agent hands to a new chat or to a chat on another server are now read by coc-server also when Node runs.
