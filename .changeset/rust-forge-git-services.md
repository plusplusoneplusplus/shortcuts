---
'@plusplusoneplusplus/coc-native': minor
'@plusplusoneplusplus/forge': major
'@plusplusoneplusplus/coc': patch
---

`WorkingTreeService`, `GitRangeService` and the local patch loaders now run in Rust in coc-native, host and WSL routes included. Import `WorkingTreeService`, `GitRangeService`, `loadRangePatch`, `loadComparisonPatch`, `loadCommitPatch`, `loadCommitShowPatch`, `loadWorkingTreePatch`, `loadCommitFiles`, `parseFullDiffAsync`, `loadSuppliedPatch`, `openRemotePatchStore` and the `GitChange`, `GitCommitRange`, `GitRangeBaseMode`, `WorkingTreeCommitContext` and `DiffContent` types from `@plusplusoneplusplus/coc-native`. Forge no longer exports them, nor its `git` and `diff` modules: the unused `GitLogService`, diff providers (`createCommitDiffProvider`, `createRangeDiffProvider`, `createWorkingTreeDiffProvider`, the pull-request providers, `IDiffProvider`), `workingTreeCommitMode`, `GitCommit`, `CommitLoadOptions`, `CommitLoadResult`, `GitCommitFile`, `GitCommentCounts` and `GitChangeCounts` were removed, along with the `./git` subpath exports.
