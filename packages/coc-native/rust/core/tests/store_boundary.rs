//! The chat database's SQL is all in `core/src/store`, `core/src/sqlite` and
//! `core/src/postgres`, so that a database needs changes there only. Everything
//! else calls their functions.

use std::fs;
use std::path::{Path, PathBuf};

use regex::Regex;

/// Databases of their own, which stay SQLite files on this computer.
const OWN_FILES: [&str; 2] = ["core/src/peer_channel/", "core/src/symbol_index/"];

fn sources(directory: &Path, found: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            sources(&path, found);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            found.push(path);
        }
    }
}

#[test]
fn only_the_store_holds_sql() {
    let sql = Regex::new(
        r#""\s*(SELECT\s|INSERT\s+(OR\s+\w+\s+)?INTO\s|UPDATE\s+\w+\s+SET\s|DELETE\s+FROM\s|CREATE\s+(TABLE|INDEX|TRIGGER|VIRTUAL)\s|ALTER\s+TABLE\s|DROP\s+\w+\s|PRAGMA\s|BEGIN\b|SAVEPOINT\s|WITH\s+\w+\s+AS\s)"#,
    )
    .unwrap();
    // Unit tests come last in a file.
    let tests = Regex::new(r"(?m)^#\[cfg\(test\)\]\n(pub(\(\w+\))? )?mod \w+ \{").unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut files = Vec::new();
    for package in ["core", "server", "napi"] {
        sources(&root.join(package).join("src"), &mut files);
    }
    let mut outside = Vec::new();
    for file in files {
        let name = file.strip_prefix(root).unwrap().to_str().unwrap().replace('\\', "/");
        let mut allowed =
            ["core/src/store/", "core/src/sqlite/", "core/src/postgres/"].iter().chain(&OWN_FILES);
        // Unit tests in files of their own.
        let test = name.rsplit('/').any(|part| part.starts_with("tests"));
        if test || allowed.any(|allowed| name.starts_with(allowed)) {
            continue;
        }
        let code = fs::read_to_string(&file).unwrap().replace("\r\n", "\n");
        let end = tests.find(&code).map_or(code.len(), |found| found.start());
        let code = &code[..end];
        for found in sql.find_iter(code) {
            let line = code[..found.start()].matches('\n').count() + 1;
            outside.push(format!("{name}:{line}"));
        }
    }
    assert!(outside.is_empty(), "SQL outside core/src/store: {}", outside.join(", "));
}

/// The files that talk to the SQLite library; everything else goes through
/// `Database`, which can then use another one.
#[test]
fn only_the_driver_uses_the_sqlite_library() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut files = Vec::new();
    for package in ["core", "server", "napi"] {
        sources(&root.join(package).join("src"), &mut files);
    }
    let driver =
        ["core/src/sqlite/mod.rs", "core/src/sqlite/reader.rs", "core/src/sqlite/backup.rs"];
    let mut users = Vec::new();
    for file in files {
        let name = file.strip_prefix(root).unwrap().to_str().unwrap().replace('\\', "/");
        let allowed = driver.iter().chain(&OWN_FILES).any(|allowed| name.starts_with(allowed));
        if !allowed && fs::read_to_string(&file).unwrap().contains("rusqlite::") {
            users.push(name);
        }
    }
    assert!(users.is_empty(), "rusqlite outside the driver: {}", users.join(", "));
}

/// The statements that both databases run hold nothing only SQLite knows.
#[test]
fn shared_sql_runs_on_postgres_too() {
    let only_sqlite = Regex::new(
        r"\browid\b|sqlite_master|INSERT OR |REPLACE INTO|COLLATE NOCASE|\bGLOB\b|LIMIT -1|IS (NOT )?\?|json_group_|json_object\(|AS BLOB|group_concat",
    )
    .unwrap();
    // SQLite's own tables, triggers and search index, and the copy, which
    // knows which database it reads.
    let own_files = ["schema.rs", "schema_sql.rs", "search_index.rs", "copy.rs"];
    let own_text = [
        "json_group_array(json_array(",
        // The search table has this column on Postgres too.
        "conversation_search.rowid",
        "cs.rowid",
        // `has_table`, which asks Postgres in another way.
        "SELECT 1 FROM sqlite_master",
        // `coc admin compact-db`, for the local file only.
        "process_results WHERE rowid > ?",
        "UPDATE process_results SET result = ? WHERE rowid",
    ];
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    sources(&root.join("store"), &mut files);
    sources(&root.join("sqlite"), &mut files);
    let mut found = Vec::new();
    for file in files {
        if own_files.iter().any(|own| file.ends_with(own)) {
            continue;
        }
        let code = fs::read_to_string(&file).unwrap();
        // Unit tests come last in a file, and open SQLite.
        let shared = code.lines().take_while(|line| *line != "#[cfg(test)]");
        for (number, line) in shared.enumerate() {
            let own = own_text.iter().any(|own| line.contains(own));
            if !own && !line.trim_start().starts_with("//") && only_sqlite.is_match(line) {
                found.push(format!("{}:{}", file.display(), number + 1));
            }
        }
    }
    assert!(found.is_empty(), "only SQLite runs: {}", found.join(", "));
}
