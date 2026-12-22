//! N-API bindings for the task-group store: `task_groups` and their
//! `task_group_members` links.
//!
//! Synchronous on the shared database's writer connection, like the process
//! store, so calls join an enclosing `NativeDatabase.transaction`. Records,
//! summaries and links cross as JSON and are mapped to and from rows in Rust
//! (`store::task_group_domain`), partial updates merged there too.

use coc_native_core::sqlite::Database;
use coc_native_core::store::task_group::{self, ChildLink, GroupFilter};
use coc_native_core::store::task_group_domain;
use napi::Result;
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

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
    /// Defaults to now.
    pub linked_at: Option<String>,
}

#[napi(object)]
pub struct NativeTaskGroupMembership {
    pub process_id: String,
    pub group_id: String,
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

    /// Insert a group or update it from `JSON.stringify` of a record, keeping
    /// `created_at` and, where the new value is absent, its title, origin
    /// process and extra. Returns the stored summary as JSON.
    #[napi]
    pub fn upsert_group_json(&self, record_json: String) -> Result<Option<String>> {
        task_group_domain::upsert_group_json(&self.database, &record_json).map_err(to_napi_error)
    }

    /// Merge `JSON.stringify` of a partial update over a stored group;
    /// returns the updated summary as JSON, or `null` when it does not exist.
    #[napi]
    pub fn update_group_json(
        &self,
        workspace_id: String,
        group_id: String,
        updates_json: String,
    ) -> Result<Option<String>> {
        task_group_domain::update_group_json(
            &self.database,
            &workspace_id,
            &group_id,
            &updates_json,
        )
        .map_err(to_napi_error)
    }

    /// A group with its children as JSON, or `null`.
    #[napi]
    pub fn get_group_json(&self, workspace_id: String, group_id: String) -> Result<Option<String>> {
        task_group_domain::get_group_json(&self.database, &workspace_id, &group_id)
            .map_err(to_napi_error)
    }

    /// A group's child links as a JSON array.
    #[napi]
    pub fn get_children_json(&self, workspace_id: String, group_id: String) -> Result<String> {
        task_group_domain::get_children_json(&self.database, &workspace_id, &group_id)
            .map_err(to_napi_error)
    }

    /// The oldest group with this id in any workspace, optionally of one
    /// type, as a JSON record without children.
    #[napi]
    pub fn find_group_anywhere_json(
        &self,
        group_id: String,
        group_type: Option<String>,
    ) -> Result<Option<String>> {
        task_group_domain::find_group_anywhere_json(
            &self.database,
            &group_id,
            group_type.as_deref(),
        )
        .map_err(to_napi_error)
    }

    /// A workspace's matching groups with children, most recently updated
    /// first, as a JSON array.
    #[napi]
    pub fn list_groups_json(
        &self,
        workspace_id: String,
        filter: Option<NativeTaskGroupFilter>,
    ) -> Result<String> {
        let filter = filter.map_or_else(GroupFilter::default, |filter| GroupFilter {
            group_type: filter.r#type,
            statuses: filter.statuses.unwrap_or_default(),
            include_hidden: filter.include_hidden.unwrap_or(false),
        });
        task_group_domain::list_groups_json(&self.database, &workspace_id, &filter)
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
            linked_at: link.linked_at.unwrap_or_else(task_group_domain::now_iso),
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

    /// `{ groupId, link }` as JSON for the group a process most recently
    /// joined, optionally of one type, or `null`.
    #[napi]
    pub fn find_membership_json(
        &self,
        workspace_id: String,
        process_id: String,
        group_type: Option<String>,
    ) -> Result<Option<String>> {
        task_group_domain::find_membership_json(
            &self.database,
            &workspace_id,
            &process_id,
            group_type.as_deref(),
        )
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
