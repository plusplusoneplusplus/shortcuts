---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

The file side of the admin data export, import and wipe (data-dir layout, export payload validation, the queue and image blob snapshot domains, and the wipe's file deletions) now runs in Rust through coc-native's storage snapshot capability. On-disk formats, results and error texts are unchanged.
