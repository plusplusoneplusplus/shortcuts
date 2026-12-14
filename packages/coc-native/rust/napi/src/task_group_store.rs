//! N-API bindings for the task-group store: `task_groups` and their
//! `task_group_members` links.
//!
//! Synchronous on the shared database's writer connection, like the process
//! store, so calls join an enclosing `NativeDatabase.transaction`. forge maps
//! rows to records and merges partial updates.

use coc_native_core::sqlite::Database;
use coc_native_core::store::task_group::{
    self, ChildLink, GroupFilter, GroupList, GroupWithMembers,
};
use napi::Result;
use napi_derive::napi;

use crate::process_store::core_row;
use crate::sqlite::{to_js_row, to_js_rows, to_napi_error, JsSqliteRow, NativeDatabaseHandle};

/// A group row and its member rows (by `member_index`, then `id`).
#[napi(object)]
pub struct NativeTaskGroupRows {
    #[napi(ts_type = "Record<string, number | string | Buffer | null>")]
    pub group: JsSqliteRow,
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub members: Vec<JsSqliteRow>,
}

/// A workspace's matching group rows, most recently updated first, and all
/// its member rows (empty when no group matched).
#[napi(object)]
pub struct NativeTaskGroupList {
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub groups: Vec<JsSqliteRow>,
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub members: Vec<JsSqliteRow>,
}

#[napi(object)]
pub struct NativeTaskGroupFilter {
    pub r#type: Option<String>,
    pub statuses: Option<Vec<String>>,
    pub include_hidden: Option<bool>,
}

#[napi(object)]
pub struct NativeTaskGroupChildLink {
    pub role: String,
    pub task_id: Option<String>,
    pub process_id: Option<String>,
    pub item_key: Option<String>,
    pub member_index: Option<i64>,
    pub linked_at: String,
}

#[napi(object)]
pub struct NativeTaskGroupMembership {
    pub process_id: String,
    pub group_id: String,
}

fn group_rows(found: GroupWithMembers) -> NativeTaskGroupRows {
    NativeTaskGroupRows { group: to_js_row(found.group), members: to_js_rows(found.members) }
}

fn group_list(list: GroupList) -> NativeTaskGroupList {
    NativeTaskGroupList { groups: to_js_rows(list.groups), members: to_js_rows(list.members) }
}

/// The task-group store's queries over one shared `NativeDatabaseHandle`.
#[napi]
pub struct NativeTaskGroupStoreHandle {
    database: Database,
}

#[napi]
impl NativeTaskGroupStoreHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Self {
        Self { database: database.database.clone() }
    }

    /// Insert a group or update it, keeping `created_at` and, where the new
    /// value is `null`, its title, origin process and extra.
    #[napi(ts_args_type = "row: Record<string, number | string | Buffer | null>")]
    pub fn upsert_group(&self, row: JsSqliteRow) -> Result<()> {
        task_group::upsert_group(&self.database, &core_row(row)).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_group(
        &self,
        workspace_id: String,
        group_id: String,
    ) -> Result<Option<NativeTaskGroupRows>> {
        task_group::get_group(&self.database, &workspace_id, &group_id)
            .map(|found| found.map(group_rows))
            .map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub fn get_member_rows(
        &self,
        workspace_id: String,
        group_id: String,
    ) -> Result<Vec<JsSqliteRow>> {
        task_group::get_member_rows(&self.database, &workspace_id, &group_id)
            .map(to_js_rows)
            .map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Record<string, number | string | Buffer | null> | null")]
    pub fn find_group_anywhere(
        &self,
        group_id: String,
        group_type: Option<String>,
    ) -> Result<Option<JsSqliteRow>> {
        task_group::find_group_anywhere(&self.database, &group_id, group_type.as_deref())
            .map(|row| row.map(to_js_row))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn list_groups(
        &self,
        workspace_id: String,
        filter: Option<NativeTaskGroupFilter>,
    ) -> Result<NativeTaskGroupList> {
        let filter = filter.map_or_else(GroupFilter::default, |filter| GroupFilter {
            group_type: filter.r#type,
            statuses: filter.statuses.unwrap_or_default(),
            include_hidden: filter.include_hidden.unwrap_or(false),
        });
        task_group::list_groups(&self.database, &workspace_id, &filter)
            .map(group_list)
            .map_err(to_napi_error)
    }

    /// Record or refresh a child link (one transaction).
    #[napi]
    pub fn link_child(
        &self,
        workspace_id: String,
        group_id: String,
        link: NativeTaskGroupChildLink,
    ) -> Result<()> {
        let link = ChildLink {
            role: link.role,
            task_id: link.task_id,
            process_id: link.process_id,
            item_key: link.item_key,
            member_index: link.member_index,
            linked_at: link.linked_at,
        };
        task_group::link_child(&self.database, &workspace_id, &group_id, &link)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn unlink_child(
        &self,
        workspace_id: String,
        group_id: String,
        process_id: String,
    ) -> Result<f64> {
        task_group::unlink_child(&self.database, &workspace_id, &group_id, &process_id)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Record<string, number | string | Buffer | null> | null")]
    pub fn find_membership(
        &self,
        workspace_id: String,
        process_id: String,
        group_type: Option<String>,
    ) -> Result<Option<JsSqliteRow>> {
        task_group::find_membership(
            &self.database,
            &workspace_id,
            &process_id,
            group_type.as_deref(),
        )
        .map(|row| row.map(to_js_row))
        .map_err(to_napi_error)
    }

    /// Oldest link first, so the last entry for a process is its latest.
    #[napi]
    pub fn list_memberships(
        &self,
        workspace_id: String,
        group_type: Option<String>,
    ) -> Result<Vec<NativeTaskGroupMembership>> {
        task_group::list_memberships(&self.database, &workspace_id, group_type.as_deref())
            .map(|pairs| {
                pairs
                    .into_iter()
                    .map(|(process_id, group_id)| NativeTaskGroupMembership {
                        process_id,
                        group_id,
                    })
                    .collect()
            })
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn remove_group(&self, workspace_id: String, group_id: String) -> Result<bool> {
        task_group::remove_group(&self.database, &workspace_id, &group_id).map_err(to_napi_error)
    }
}
