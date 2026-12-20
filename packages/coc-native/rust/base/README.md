# coc-base

Shared foundation for CoC's Rust crates, the counterpart of `@plusplusoneplusplus/coc-core`. The optional `napi` feature exposes the error-code string enums; binding crates expose path and workspace helpers.

| Module | Mirrors | Contents |
|--------|---------|----------|
| `logging` | `coc-core/logger.ts`, `coc/src/pino-setup.ts`, forge `createPinoAdapter` | `PinoLayer`, a `tracing` layer that writes pino 9 JSON lines (`level` 10..50, `time` epoch ms, `pid`, `hostname`, optional `name`, bindings, span fields, event fields, `msg` last); `LogCategory`; `parse_pino_level`; `init` |
| `errors` | `coc-core/errors` | `ErrorCode`, `WorkflowErrorCode` (same wire strings), `map_system_error_code`, `CocError` (`PipelineCoreError`: code, ordered meta, source, `to_detailed_string`, `wrap`), `error_cause_message` |
| `cancellation` | `coc-core/runtime/cancellation.ts` | tokio-util `CancellationToken` re-export, `throw_if_cancelled`, `CancellationTokenExt::check` |
| `paths` | `coc-shared/path-utils.ts` browser helpers, `serve.ts` `resolveDataDir`, `expandHomePath` | `expand_home_path`, `resolve_data_dir`, `resolve_coc_data_dir` (`--data-dir` \|\| `COC_DATA_DIR` \|\| `~/.coc`), `desktop_data_dir`, `config_file_path_for_data_dir`, WSL/drive path-string helpers |

## Log format

```text
{"level":40,"time":1700000000000,"pid":4242,"hostname":"devbox","store":"ai-service","category":"Git","msg":"fetch slow"}
```

`tracing::warn!(category = LogCategory::Git.as_str(), "fetch slow")` under a layer with binding `store = "ai-service"` writes the same bytes as `createPinoAdapter(root.child({ store: 'ai-service' })).warn('Git', 'fetch slow')`. The golden tests in `src/logging.rs` were checked against pino 9. An error field (`err = &e as &dyn Error`) follows `pino.stdSerializers.err`, except that Rust has no stack: `stack` is the `"<type>: <message>"` header line, and sources are folded into `message` rather than emitted as `cause`.

Directory containment and WSL execution-context helpers, including the default-distro cache and the `wsl.exe` lookup, live in `workspace.rs`. The N-API boundary reads the real platform and environment; synchronous helpers use the cached distro and async helpers resolve it on demand.

## Test

```sh
cargo test --manifest-path packages/coc-native/rust/Cargo.toml -p coc-base
```

`scripts/ci/native-rust-checks.sh` runs its clippy and tests on every platform.

`workspace` and `exec` hold the former `coc-core` platform code (WSL/Windows execution contexts, `isWithinDirectory`, `exec`/`exec_file`). `tests/workspace_golden.rs` replays goldens from the old TS.
