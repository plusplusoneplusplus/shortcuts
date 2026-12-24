//! What a bridge saves for each workspace: a list of rows in one file, read
//! once and written whole. Unknown fields are kept.

use super::files::replace_file;
use crate::ralph::json::Js;
use crate::storage_snapshot::layout::repo_data_path;

/// Names a row for as long as its [`SavedRows`] is open.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct RowKey(u64);

pub(super) trait Row {
    fn from_saved(row: Js) -> Self;
    fn saved(&self) -> &Js;
}

/// Reads the rows of a workspace as JSON, or says what is wrong with them.
type Read = fn(data_dir: &str, workspace_id: &str) -> Result<String, String>;

struct Workspace<R> {
    id: String,
    rows: Vec<(RowKey, R)>,
}

pub(super) struct SavedRows<R> {
    data_dir: String,
    file_name: &'static str,
    read: Read,
    /// In the order they were read.
    workspaces: Vec<Workspace<R>>,
    last_key: u64,
}

impl<R: Row> SavedRows<R> {
    pub fn new(data_dir: &str, file_name: &'static str, read: Read) -> Self {
        Self { data_dir: data_dir.into(), file_name, read, workspaces: Vec::new(), last_key: 0 }
    }

    /// A workspace's rows, read from its file the first time.
    pub fn of(&mut self, workspace_id: &str) -> Result<&mut Vec<(RowKey, R)>, String> {
        let known = self.workspaces.iter().position(|workspace| workspace.id == workspace_id);
        let at = match known {
            Some(at) => at,
            None => {
                let saved = (self.read)(&self.data_dir, workspace_id)?;
                let Some(Js::Arr(saved)) = Js::parse(&saved) else { return Err(saved) };
                let rows = saved.into_iter().map(|row| (self.key(), R::from_saved(row))).collect();
                self.workspaces.push(Workspace { id: workspace_id.into(), rows });
                self.workspaces.len() - 1
            }
        };
        Ok(&mut self.workspaces[at].rows)
    }

    pub fn key(&mut self) -> RowKey {
        self.last_key += 1;
        RowKey(self.last_key)
    }

    pub fn save(&self, workspace_id: &str) -> Result<(), String> {
        let of = self.workspaces.iter().find(|workspace| workspace.id == workspace_id);
        let rows = of.into_iter().flat_map(|workspace| &workspace.rows);
        let rows = Js::Arr(rows.map(|(_, row)| row.saved().clone()).collect());
        let file = repo_data_path(&self.data_dir, workspace_id, self.file_name);
        // A field that was taken away keeps its place, as it does in Node.
        replace_file(&file, &rows.stringify().unwrap_or_default())
    }

    /// The rows read so far.
    pub fn entries(&self) -> impl Iterator<Item = (RowKey, &R)> {
        self.workspaces.iter().flat_map(|of| &of.rows).map(|(key, row)| (*key, row))
    }

    pub fn get(&self, key: RowKey) -> Option<&R> {
        self.entries().find(|(own, _)| *own == key).map(|(_, row)| row)
    }

    pub fn get_mut(&mut self, key: RowKey) -> Option<&mut R> {
        let mut rows = self.workspaces.iter_mut().flat_map(|of| &mut of.rows);
        rows.find(|(own, _)| *own == key).map(|(_, row)| row)
    }

    /// Changes a row and saves it. A change that can't be saved stays in
    /// memory, and the failure is the caller's.
    pub fn change(&mut self, key: RowKey, change: impl FnOnce(&mut R)) -> Result<(), String> {
        let rows = self.workspaces.iter_mut().flat_map(|of| {
            let id = &of.id;
            of.rows.iter_mut().map(move |(own, row)| (id, own, row))
        });
        let Some((workspace, _, row)) = { rows }.find(|(_, own, _)| **own == key) else {
            return Ok(());
        };
        change(row);
        let workspace = workspace.clone();
        self.save(&workspace)
    }

    /// Adds a row and saves it, or does neither.
    pub fn add(&mut self, workspace_id: &str, row: R) -> Result<RowKey, String> {
        let key = self.key();
        self.of(workspace_id)?.push((key, row));
        if let Err(error) = self.save(workspace_id) {
            self.of(workspace_id)?.pop();
            return Err(error);
        }
        Ok(key)
    }
}
