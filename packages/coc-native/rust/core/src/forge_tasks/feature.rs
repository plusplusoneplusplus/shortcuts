//! What a feature folder offers a from-feature prompt (was forge's
//! `gatherFeatureContext`): the description and files of `related.yaml`,
//! `plan.md`, `spec.md` and the first `*.plan.md` / `*.spec.md` in `readdir`
//! order.

use std::fs;
use std::io;

use coc_base::workspace::node_path_join;

use crate::js_yaml_load::{load, Mapping, Value};

/// What a feature folder holds for a from-feature prompt.
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FeatureFolderFiles {
    /// `description` of `related.yaml`.
    pub description: Option<String>,
    /// The paths of the files `related.yaml` lists.
    pub related_files: Option<Vec<String>>,
    /// Why an existing `related.yaml` was left out: it did not read, or it is
    /// not YAML.
    pub related_error: Option<String>,
    pub plan_content: Option<String>,
    pub spec_content: Option<String>,
}

/// A read failure, worded like Node's `fs.promises.readFile` error.
#[derive(Clone, Debug, PartialEq)]
pub struct FeatureReadError {
    pub code: String,
    pub message: String,
}

fn join(base: &str, name: &str) -> String {
    node_path_join(cfg!(windows), &[base, name])
}

/// `fs.existsSync`: `stat` succeeds (links followed).
fn exists(path: &str) -> bool {
    fs::metadata(path).is_ok()
}

fn node_error(error: &io::Error, path: &str) -> FeatureReadError {
    let (code, text) = match error.kind() {
        io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        io::ErrorKind::IsADirectory => {
            return FeatureReadError {
                code: "EISDIR".into(),
                message: "EISDIR: illegal operation on a directory, read".into(),
            }
        }
        _ => ("EIO", "i/o error"),
    };
    FeatureReadError { code: code.into(), message: format!("{code}: {text}, open '{path}'") }
}

/// `fs.promises.readFile(path, 'utf-8')`: lossy UTF-8, BOM kept.
fn read_text(path: &str) -> Result<String, FeatureReadError> {
    if fs::metadata(path).is_ok_and(|metadata| metadata.is_dir()) {
        return Err(FeatureReadError {
            code: "EISDIR".into(),
            message: "EISDIR: illegal operation on a directory, read".into(),
        });
    }
    fs::read(path)
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .map_err(|error| node_error(&error, path))
}

/// Names in `readdir` order (bytes on Unix, the filesystem's on Windows);
/// unreadable is empty.
fn read_dir_names(dir: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let Ok(mut names) =
        entries.map(|entry| entry.map(|e| e.file_name())).collect::<Result<Vec<_>, _>>()
    else {
        return Vec::new();
    };
    if cfg!(not(windows)) {
        names.sort();
    }
    names.into_iter().map(|name| name.to_string_lossy().into_owned()).collect()
}

fn is_unset(text: &Option<String>) -> bool {
    text.as_deref().is_none_or(str::is_empty)
}

fn text_of(item: &Mapping, key: &str) -> Option<String> {
    match item.get(key) {
        Some(Value::Str(text)) => Some(String::from_utf16_lossy(text)),
        _ => None,
    }
}

/// Takes over what `related.yaml` says; a scalar or an empty file says nothing.
fn add_related(files: &mut FeatureFolderFiles, yaml: &str) -> Result<(), String> {
    let Some(document) = load(yaml).map_err(|error| error.to_string())? else { return Ok(()) };
    let root = match &document.root {
        Value::Map(root) => &document.mappings[*root],
        Value::Seq(_) => &Mapping::default(),
        _ => return Ok(()),
    };
    let items = match root.get("items") {
        Some(Value::Seq(items)) => document.sequences[*items].as_slice(),
        _ => &[],
    };
    let paths = items.iter().filter_map(|item| {
        let Value::Map(item) = item else { return None };
        let item = &document.mappings[*item];
        let is_file = text_of(item, "type").as_deref() == Some("file");
        text_of(item, "path").filter(|path| is_file && !path.is_empty())
    });
    files.related_files = Some(paths.collect());
    files.description = text_of(root, "description");
    Ok(())
}

/// Reads in the old order; a plan or spec that exists but does not read fails
/// the whole call, as the old `await readFile` did.
pub fn read_feature_folder(folder: &str) -> Result<FeatureFolderFiles, FeatureReadError> {
    let mut files = FeatureFolderFiles::default();

    let related = join(folder, "related.yaml");
    if exists(&related) {
        let text = read_text(&related).map_err(|error| error.message);
        files.related_error = text.and_then(|text| add_related(&mut files, &text)).err();
    }

    let plan = join(folder, "plan.md");
    if exists(&plan) {
        files.plan_content = Some(read_text(&plan)?);
    }
    let spec = join(folder, "spec.md");
    if exists(&spec) {
        files.spec_content = Some(read_text(&spec)?);
    }

    for name in read_dir_names(folder) {
        // An empty plan or spec counts as missing, as `!context.planContent` did.
        if is_unset(&files.plan_content) && name.ends_with(".plan.md") {
            files.plan_content = Some(read_text(&join(folder, &name))?);
        }
        if is_unset(&files.spec_content) && name.ends_with(".spec.md") {
            files.spec_content = Some(read_text(&join(folder, &name))?);
        }
    }
    Ok(files)
}
