---
"@plusplusoneplusplus/coc": patch
---

Show an offline remote server clearly in the Projects view. The server dot follows the real connection (with a label and tooltip), "Failed to fetch" becomes "Can't reach <server>" with Try again, last known projects stay in the list dimmed, the project page and open threads say the server is offline, and the section recovers on its own. Short blips under 5 seconds no longer flicker.

If the first load of the page fails (for example the server is restarting), the page now reads the project list and settings again when the server answers, and the Inbox no longer says "Nothing needs you right now" when it could not read.
