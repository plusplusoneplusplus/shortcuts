---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
---

Chats in a sandbox on another server now open their files. Clicking a file a sandbox chat wrote (for example a screenshot under /tmp) read it from this computer and failed with "Workspace not found"; the file preview and folder explorer now read from the server that runs the sandbox. A project thread started on a remote server also gets the images and files its prompt names from this computer's uploads, sent along as attachments instead of a local path the remote can't open.
