# Diff module

One `IDiffProvider` interface over five diff sources. Patch parsing and processing are Rust-owned (`coc-native`); TypeScript keeps no parsed-patch cache and owns authentication for remote sources.

| Kind | Factory | Data |
|------|---------|------|
| `commit` | `createCommitDiffProvider(repoRoot, commitHash)` | Native Git or WSL transport |
| `range` | `createRangeDiffProvider(repoRoot, baseRef, headRef)` | Native Git or WSL transport |
| `working-tree` | `createWorkingTreeDiffProvider(repoRoot, scope)` | Native Git or WSL transport |
| `pr` | `createPullRequestDiffProvider(source, service)` | ADO/GitHub via a `getDiff()` service (`PullRequestDiffService`, implemented by `@plusplusoneplusplus/coc-git-providers`) |
| `pr-iteration` | `createPullRequestIterationDiffProvider(source, fetchDiff)` | Caller-supplied fetch |

PR factories also have `*FromParams` variants. All factories build on `createPatchDiffProvider` (`diff-utils.ts`), the shared five-operation facade.

```ts
interface IDiffProvider {
  readonly source: DiffSource;
  listFiles(): Promise<DiffFileEntry[]>;                       // status, +/-, binary
  getFileDiff(path: string, options?: GetFileDiffOptions): Promise<DiffContent>;
  getFullDiff(): Promise<DiffContent>;
  prefetchAll(): Promise<Map<string, DiffContent>>;           // faster than N getFileDiff calls
  getSummary(): Promise<DiffSummary>;
}
```

`GetFileDiffOptions.maxLines` caps per-file output; results then set `DiffContent.truncated` with the original line count. `parseFullDiffAsync(raw)` parses supplied patch text on a native worker. Native load failures propagate with rebuild instructions.

Files: `types.ts` (contracts), `git-diff-provider.ts` and `local-patch.ts` (local sources), `pr-diff-provider.ts` and `remote-patch.ts` (remote sources and their scoped lifetimes), `diff-utils.ts` (facade and native conversion), `index.ts` (exports).
