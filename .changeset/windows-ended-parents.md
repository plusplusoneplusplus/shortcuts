---
"@plusplusoneplusplus/coc-native": patch
---

On Windows, Stop no longer takes a program for part of a command, or a command for part of CoC's own ancestors, because it got the process number of a parent that had ended. Such a command said "its process could not be identified", and Stop could end the other program.
