---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
"@plusplusoneplusplus/coc-native": patch
---

An open project page on a Linux server no longer reloads its file list and Git status in an endless loop. On Linux the file watcher saw every file that `git status` opened; a big tree filled its queue and the overflow was reported as "rescan". The watcher now ignores reads, and the Git status and working-tree diff reads no longer take optional locks, so they leave `.git/index` alone. The page also waits at least 0.75 s between live reloads and merges changes that arrive meanwhile into one.
