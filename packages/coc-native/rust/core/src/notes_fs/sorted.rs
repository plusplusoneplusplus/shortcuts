//! The Notes tree in the order the sidebar shows it: folders before pages,
//! each by name as `localeCompare` sorts them, with the names a folder's
//! `.order.json` lists moved to the front.

use std::cmp::Ordering;
use std::collections::HashMap;

use super::tree::{NotesTree, TreeEntry, TreeEntryKind};
use crate::repo_files::locale_compare;

/// One notebook, section or page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SortedEntry {
    pub name: String,
    pub path: String,
    pub kind: TreeEntryKind,
    /// Present exactly for a page.
    pub last_modified_at: Option<String>,
    /// Present exactly for a folder.
    pub children: Option<Vec<SortedEntry>>,
}

fn compare_siblings(a: &TreeEntry, b: &TreeEntry) -> Ordering {
    let is_page = |e: &TreeEntry| e.kind == TreeEntryKind::Page;
    is_page(a).cmp(&is_page(b)).then_with(|| locale_compare(&a.name, &b.name))
}

/// Move the items `order` names to the front, in its order (a repeated name
/// counts where it is last). The others keep their order.
pub fn apply_order<T>(items: Vec<T>, name: impl Fn(&T) -> &str, order: &[String]) -> Vec<T> {
    let positions: HashMap<&str, usize> =
        order.iter().enumerate().map(|(at, name)| (name.as_str(), at)).collect();
    let mut items = items;
    items.sort_by_key(|item| positions.get(name(item)).copied().unwrap_or(usize::MAX));
    items
}

fn sort_level(mut entries: Vec<TreeEntry>, order: &[String]) -> Vec<SortedEntry> {
    entries.sort_by(compare_siblings);
    apply_order(entries, |e| &e.name, order)
        .into_iter()
        .map(|entry| SortedEntry {
            children: (entry.kind != TreeEntryKind::Page).then(|| {
                sort_level(
                    entry.children.unwrap_or_default(),
                    &entry.explicit_order.unwrap_or_default(),
                )
            }),
            name: entry.name,
            path: entry.path,
            kind: entry.kind,
            last_modified_at: entry.last_modified_at,
        })
        .collect()
}

/// A scan in display order.
pub fn sort_tree(tree: NotesTree) -> Vec<SortedEntry> {
    sort_level(tree.entries, &tree.explicit_order)
}
