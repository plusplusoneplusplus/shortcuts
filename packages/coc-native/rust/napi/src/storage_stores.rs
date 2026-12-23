//! N-API bindings for the generic `documents` records, the per-turn timings
//! and each chat's latest tool inventory. Stores are synchronous on the
//! shared database's writer connection, so an enclosing TypeScript
//! `db.transaction` keeps its atomicity. Records and snapshots cross as JSON
//! text.

use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::{self, Documents};
use coc_native_core::store::tool_inventory::{self, Inventory, InventoryTurn};
use coc_native_core::store::turn_performance::{
    self, TurnPerformanceFilter, TurnPerformanceRecord,
};
use napi::Result;
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

/// Mark every cached `documents` listing stale, after a write with raw SQL.
#[napi]
pub fn note_documents_written() {
    documents::note_written();
}

/// `[a,b]` from the records' own JSON text.
fn json_array(rows: &[(String, String)]) -> String {
    let mut out = String::with_capacity(rows.iter().map(|(_, json)| json.len() + 1).sum());
    out.push('[');
    for (at, (_, json)) in rows.iter().enumerate() {
        if at > 0 {
            out.push(',');
        }
        out.push_str(json);
    }
    out.push(']');
    out
}

/// One collection of the `documents` table; creating it creates the table.
#[napi]
pub struct NativeDocumentsHandle {
    documents: Documents,
}

#[napi]
impl NativeDocumentsHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle, collection: String) -> Result<Self> {
        let documents =
            Documents::new(database.database.clone(), collection).map_err(to_napi_error)?;
        Ok(Self { documents })
    }

    /// The record's JSON text.
    #[napi]
    pub fn get(&self, workspace_id: String, id: String) -> Result<Option<String>> {
        self.documents.get(&workspace_id, &id).map_err(to_napi_error)
    }

    /// The record's JSON text, from the cached listing.
    #[napi]
    pub fn get_cached(&self, workspace_id: String, id: String) -> Result<Option<String>> {
        self.documents.get_cached(&workspace_id, &id).map_err(to_napi_error)
    }

    /// The workspace's records as one JSON array, ordered by id.
    #[napi]
    pub fn list(&self, workspace_id: String) -> Result<String> {
        self.documents.list(&workspace_id).map(|rows| json_array(&rows)).map_err(to_napi_error)
    }

    /// `list`, from memory while nothing in this process wrote the table.
    #[napi]
    pub fn list_cached(&self, workspace_id: String) -> Result<String> {
        self.documents
            .list_cached(&workspace_id)
            .map(|rows| json_array(&rows))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn list_ids(&self, workspace_id: String) -> Result<Vec<String>> {
        self.documents.list_ids(&workspace_id).map_err(to_napi_error)
    }

    #[napi]
    pub fn list_workspace_ids(&self) -> Result<Vec<String>> {
        self.documents.list_workspace_ids().map_err(to_napi_error)
    }

    #[napi]
    pub fn put(&self, workspace_id: String, id: String, json: String, now_ms: f64) -> Result<()> {
        self.documents.put(&workspace_id, &id, &json, now_ms as i64).map_err(to_napi_error)
    }

    /// Whether a record was removed.
    #[napi]
    pub fn delete(&self, workspace_id: String, id: String) -> Result<bool> {
        self.documents.delete(&workspace_id, &id).map_err(to_napi_error)
    }

    /// Delete every workspace's records last written before `cutoffMs`.
    #[napi]
    pub fn delete_older_than(&self, cutoff_ms: f64) -> Result<i64> {
        self.documents.delete_older_than(cutoff_ms as i64).map_err(to_napi_error)
    }
}

// ============================================================================
// Turn performance
// ============================================================================

/// A `turn_performance` row. Absent optional fields are `null` in the database.
#[napi(object)]
pub struct NativeTurnPerformanceRow {
    pub id: String,
    pub process_id: String,
    pub turn_index: f64,
    pub workspace_id: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort_tier: Option<String>,
    pub mode: Option<String>,
    pub kind: Option<String>,
    pub enqueued_at: Option<String>,
    pub started_at: String,
    pub first_output_at: Option<String>,
    pub ended_at: String,
    pub ttft_ms: Option<f64>,
    pub queue_wait_ms: Option<f64>,
    pub generation_ms: Option<f64>,
    pub wall_ms: f64,
    pub input_tokens: Option<f64>,
    pub output_tokens: Option<f64>,
    pub total_tokens: Option<f64>,
    pub tps_generation: Option<f64>,
    pub tps_wall: Option<f64>,
    pub status: String,
}

macro_rules! convert_row {
    ($from:ty, $to:ty) => {
        impl From<$from> for $to {
            fn from(row: $from) -> Self {
                Self {
                    id: row.id,
                    process_id: row.process_id,
                    turn_index: row.turn_index,
                    workspace_id: row.workspace_id,
                    provider: row.provider,
                    model: row.model,
                    effort_tier: row.effort_tier,
                    mode: row.mode,
                    kind: row.kind,
                    enqueued_at: row.enqueued_at,
                    started_at: row.started_at,
                    first_output_at: row.first_output_at,
                    ended_at: row.ended_at,
                    ttft_ms: row.ttft_ms,
                    queue_wait_ms: row.queue_wait_ms,
                    generation_ms: row.generation_ms,
                    wall_ms: row.wall_ms,
                    input_tokens: row.input_tokens,
                    output_tokens: row.output_tokens,
                    total_tokens: row.total_tokens,
                    tps_generation: row.tps_generation,
                    tps_wall: row.tps_wall,
                    status: row.status,
                }
            }
        }
    };
}
convert_row!(NativeTurnPerformanceRow, TurnPerformanceRecord);
convert_row!(TurnPerformanceRecord, NativeTurnPerformanceRow);

/// Which turns to read; an absent field does not restrict.
#[napi(object)]
pub struct NativeTurnPerformanceQuery {
    pub days: Option<f64>,
    pub process_id: Option<String>,
    pub first_turn_only: bool,
    pub statuses: Vec<String>,
    /// The reference time of `days`, epoch milliseconds.
    pub now_ms: f64,
}

/// The turn timings; creating it creates the table and its indexes.
#[napi]
pub struct NativeTurnPerformanceHandle {
    database: Database,
}

#[napi]
impl NativeTurnPerformanceHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        turn_performance::ensure_turn_performance_table(&database.database)
            .map_err(to_napi_error)?;
        Ok(Self { database: database.database.clone() })
    }

    /// Insert or replace one turn.
    #[napi]
    pub fn record(&self, row: NativeTurnPerformanceRow) -> Result<()> {
        turn_performance::record_turn(&self.database, &row.into()).map_err(to_napi_error)
    }

    /// The matching turns, newest first.
    #[napi]
    pub fn query(
        &self,
        query: NativeTurnPerformanceQuery,
    ) -> Result<Vec<NativeTurnPerformanceRow>> {
        let filter = TurnPerformanceFilter {
            days: query.days.map(|days| (days, query.now_ms)),
            process_id: query.process_id,
            first_turn_only: query.first_turn_only,
            statuses: query.statuses,
        };
        turn_performance::query_turns(&self.database, &filter)
            .map(|rows| rows.into_iter().map(Into::into).collect())
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn prune_older_than(&self, cutoff: String) -> Result<i64> {
        turn_performance::prune_turns(&self.database, &cutoff).map_err(to_napi_error)
    }

    #[napi]
    pub fn delete_all(&self) -> Result<()> {
        turn_performance::delete_all_turns(&self.database).map_err(to_napi_error)
    }
}

// ============================================================================
// Tool inventory
// ============================================================================

#[napi(object)]
pub struct NativeToolInventoryTurn {
    pub workspace_id: String,
    pub process_id: String,
    pub turn_id: String,
    pub turn_index: f64,
    pub provider: String,
    pub started_at: String,
}

impl From<NativeToolInventoryTurn> for InventoryTurn {
    fn from(turn: NativeToolInventoryTurn) -> Self {
        Self {
            workspace_id: turn.workspace_id,
            process_id: turn.process_id,
            turn_id: turn.turn_id,
            turn_index: turn.turn_index,
            provider: turn.provider,
            started_at: turn.started_at,
        }
    }
}

impl From<InventoryTurn> for NativeToolInventoryTurn {
    fn from(turn: InventoryTurn) -> Self {
        Self {
            workspace_id: turn.workspace_id,
            process_id: turn.process_id,
            turn_id: turn.turn_id,
            turn_index: turn.turn_index,
            provider: turn.provider,
            started_at: turn.started_at,
        }
    }
}

#[napi(object)]
pub struct NativeToolInventory {
    /// `unavailable`, `pending` or `captured`.
    pub state: String,
    pub turn: Option<NativeToolInventoryTurn>,
    /// The captured inventory, as JSON text.
    pub snapshot: Option<String>,
}

/// Each chat's latest tool inventory; creating it creates the table.
#[napi]
pub struct NativeToolInventoryHandle {
    database: Database,
}

#[napi]
impl NativeToolInventoryHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        tool_inventory::ensure_tool_inventory_table(&database.database).map_err(to_napi_error)?;
        Ok(Self { database: database.database.clone() })
    }

    /// Make the chat's row pending for this turn.
    #[napi]
    pub fn begin(&self, turn: NativeToolInventoryTurn) -> Result<()> {
        tool_inventory::begin_turn(&self.database, &turn.into()).map_err(to_napi_error)
    }

    /// Store the turn's inventory; false when the turn no longer owns the row.
    #[napi]
    pub fn record(
        &self,
        turn: NativeToolInventoryTurn,
        inventory: String,
        unsafe_schemas: Vec<u32>,
    ) -> Result<bool> {
        tool_inventory::record_inventory(&self.database, &turn.into(), &inventory, &unsafe_schemas)
            .map_err(to_napi_error)
    }

    /// `null` when the process is missing or another workspace's.
    #[napi]
    pub fn get(
        &self,
        workspace_id: String,
        process_id: String,
    ) -> Result<Option<NativeToolInventory>> {
        let found = tool_inventory::read_inventory(&self.database, &workspace_id, &process_id)
            .map_err(to_napi_error)?;
        Ok(found.map(|inventory| match inventory {
            Inventory::Unavailable => {
                NativeToolInventory { state: "unavailable".into(), turn: None, snapshot: None }
            }
            Inventory::Pending(turn) => NativeToolInventory {
                state: "pending".into(),
                turn: Some(turn.into()),
                snapshot: None,
            },
            Inventory::Captured(turn, snapshot) => NativeToolInventory {
                state: "captured".into(),
                turn: Some(turn.into()),
                snapshot: Some(snapshot),
            },
        }))
    }
}
