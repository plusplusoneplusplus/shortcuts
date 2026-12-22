//! The user's saved project order: one list of project ids in
//! `<dataDir>/project-order.json`. The sorting rules live in coc-api, shared
//! with the mock server.

use std::fs;

use coc_base::workspace::node_path_join;

use super::file::string_list;
use super::values::strings;
use super::GroupError;
use crate::forge_skills::node_fs;
use crate::ralph::json::Js;

const ORDER_FILE_NAME: &str = "project-order.json";

fn order_path(data_dir: &str) -> String {
    node_path_join(cfg!(windows), &[data_dir, ORDER_FILE_NAME])
}

/// The saved order; empty when nothing was saved or the file is unreadable.
pub fn read(data_dir: &str) -> Vec<String> {
    let parsed = node_fs::read_text(&order_path(data_dir)).ok().and_then(|t| Js::parse(&t));
    parsed.map_or_else(Vec::new, |parsed| string_list(&parsed.prop("order")))
}

/// Saves the order through a temporary file and a rename.
pub fn write(data_dir: &str, ids: Vec<String>) -> Result<(), GroupError> {
    fs::create_dir_all(data_dir).map_err(|e| GroupError::fs(&e, "mkdir", data_dir))?;
    let path = order_path(data_dir);
    let tmp = format!("{path}.{}.tmp", std::process::id());
    let text = Js::obj(vec![("order", strings(ids))]).to_pretty_json().unwrap_or_default() + "\n";
    fs::write(&tmp, text).map_err(|e| GroupError::fs(&e, "open", &tmp))?;
    fs::rename(&tmp, &path).map_err(|e| GroupError::fs(&e, "rename", &tmp))
}
