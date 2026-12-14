---
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

Delete the `@plusplusoneplusplus/coc-workflow` package. Forge drops its map-reduce framework, pipeline template, filter and input-generator helpers, and the `./map-reduce` subpath; it now owns the skill resolver, the template engine and the concurrency limiter. Ralph's portable prompt and parser logic moved into the CoC server, and the bundled `pipeline-generator` skill is gone.
