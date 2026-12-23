//! The task tree the Tasks panel shows: every task folder of the repo, their
//! `archive` folders included.

use super::{stat, TaskRepo};
use crate::forge_tasks::{scan_archive_folder, scan_task_hierarchy, ScannedTaskFolder};

fn set_task_root(folder: &mut ScannedTaskFolder, root: &str) {
    folder.task_root_path = Some(root.to_owned());
    for child in &mut folder.children {
        set_task_root(child, root);
    }
}

fn is_dir(path: &str) -> bool {
    stat(path).is_ok_and(|m| m.is_dir())
}

impl TaskRepo {
    fn scan_root(&self, root: &str) -> ScannedTaskFolder {
        let mut tree = scan_task_hierarchy(root);
        let archive = self.np().join(&[root, "archive"]);
        if is_dir(&archive) {
            tree.children.push(scan_archive_folder(&archive));
        }
        set_task_root(&mut tree, root);
        tree
    }

    /// The repo's own task folder, or with extra folders configured, every
    /// existing one under a virtual `Tasks` root (one alone is the root).
    pub fn tree(&self) -> ScannedTaskFolder {
        if self.saved_folder_paths().is_none_or(|extra| extra.is_empty()) {
            return self.scan_root(&self.primary_root());
        }
        let mut found: Vec<(String, ScannedTaskFolder)> = self
            .all_roots()
            .into_iter()
            .filter(|root| is_dir(&root.absolute_path))
            .map(|root| (root.label, self.scan_root(&root.absolute_path)))
            .collect();
        if found.len() == 1 {
            return found.remove(0).1;
        }
        ScannedTaskFolder {
            name: "Tasks".to_owned(),
            folder_path: String::new(),
            relative_path: String::new(),
            is_archived: false,
            children: found
                .into_iter()
                .map(|(name, folder)| ScannedTaskFolder { name, ..folder })
                .collect(),
            document_groups: Vec::new(),
            single_documents: Vec::new(),
            context_documents: None,
            task_root_path: None,
        }
    }
}
