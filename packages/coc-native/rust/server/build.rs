//! Finds the RPC services (`src/services/*.rs`) and the file stores
//! (`src/file_stores/*.rs`) so that adding one is adding a file: nothing
//! shared lists them, and parallel changes never conflict on a list.
//!
//! A service file exports `pub const SERVICE: &str` (its proto name) and
//! `pub fn register(registry: &mut Registry, context: &ServiceContext)`. A file store
//! exports `pub fn store() -> FileStore`.

use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    let src = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("src");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());

    let services = modules(&src.join("services"));
    let mut code = String::new();
    for (name, path) in &services {
        writeln!(code, "#[path = {path:?}]\npub mod {name};").unwrap();
    }
    code.push_str(
        "\n/// Every service with Rust handlers, by proto name.\npub const SERVED: &[&str] = &[\n",
    );
    for (name, _) in &services {
        writeln!(code, "    {name}::SERVICE,").unwrap();
    }
    code.push_str("];\n\n/// Register each service `owners` gives to `server`.\n");
    code.push_str("fn register_owned(registry: &mut Registry, owners: &ServiceOwners, context: &ServiceContext) {\n");
    for (name, _) in &services {
        writeln!(
            code,
            "    if owners.owner({name}::SERVICE) == StoreOwner::Server {{\n        {name}::register(registry, context);\n    }}"
        )
        .unwrap();
    }
    code.push_str("}\n");
    fs::write(out.join("services_gen.rs"), code).unwrap();

    let stores = modules(&src.join("file_stores"));
    let mut code = String::new();
    for (name, path) in &stores {
        writeln!(code, "#[path = {path:?}]\nmod {name};").unwrap();
    }
    code.push_str("\n/// Every file store, ordered by file name.\nfn every_store() -> Vec<FileStore> {\n    vec![\n");
    for (name, _) in &stores {
        writeln!(code, "        {name}::store(),").unwrap();
    }
    code.push_str("    ]\n}\n");
    fs::write(out.join("file_stores_gen.rs"), code).unwrap();

    println!("cargo:rerun-if-changed=src/services");
    println!("cargo:rerun-if-changed=src/file_stores");
}

/// The `.rs` files in `dir`, sorted, as (module name, absolute path).
fn modules(dir: &Path) -> Vec<(String, String)> {
    let mut found: Vec<(String, String)> = fs::read_dir(dir)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", dir.display()))
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "rs"))
        .map(|path| {
            let name = path.file_stem().unwrap().to_str().unwrap().to_owned();
            assert!(
                name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'),
                "{} is not a module name",
                path.display()
            );
            (name, path.to_str().unwrap().to_owned())
        })
        .collect();
    found.sort();
    found
}
