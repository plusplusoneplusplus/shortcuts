//! Canvas and artifact persistence for `packages/coc/src/server/canvas`:
//! the record store (descriptors, content, version snapshots, comments,
//! the legacy `canvases/` → `artifacts/` move, per-record cross-process
//! locks and staged commits), where a project's artifacts are and moving them
//! (`location`), the rules for user saves and new comments,
//! record id and file path rules, Excalidraw scene normalization and Kusto
//! state parsing.
//!
//! coc keeps the mutation service, notifications, routes and logging; the
//! store hands its corruption reports back for coc to log.
//! `tests/fixtures/canvas_store/golden.json` pins the TypeScript it replaced.

pub mod edits;
pub mod excalidraw;
pub mod file;
pub mod folder_moves;
pub mod fsx;
pub mod ids;
pub mod js;
pub mod kusto;
pub mod location;
pub mod lock;
pub mod store;

pub use store::{read_version_meta, CanvasStore, Report, UpdateResult};
