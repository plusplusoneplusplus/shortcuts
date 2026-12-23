//! Finds the RPC services (`src/services/*.rs`) so that adding one is adding a
//! file: nothing shared lists them, and parallel changes never conflict on a
//! list.
//!
//! A service file exports `pub const SERVICE: &str` (its proto name) and
//! `pub fn register(registry: &mut Registry, context: &ServiceContext)`. A file
//! there without `pub const SERVICE` is a helper module and is only declared.
//! A service that works only while this process owns some stores says which in
//! its own file, `pub const STORES: &[StoreId]`; the start check reads them
//! from the generated `SERVICE_STORES`.

use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    let dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("src/services");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());

    let modules = modules(&dir);
    let services: Vec<&str> =
        modules.iter().filter(|m| m.service).map(|m| m.name.as_str()).collect();
    let with_stores: Vec<&str> =
        modules.iter().filter(|m| m.service && m.stores).map(|m| m.name.as_str()).collect();
    let mut code = String::new();
    for module in &modules {
        writeln!(code, "#[path = {:?}]\npub mod {};", module.path, module.name).unwrap();
    }
    code.push_str(
        "\n/// Every service with Rust handlers, by proto name.\npub const SERVED: &[&str] = &[\n",
    );
    for name in &services {
        writeln!(code, "    {name}::SERVICE,").unwrap();
    }
    code.push_str("];\n\n/// The stores each service needs (its `STORES`): its handlers work only while\n/// this process owns them, and the start refuses the service without them.\npub const SERVICE_STORES: &[(&str, &[StoreId])] = &[\n");
    for name in &with_stores {
        writeln!(code, "    ({name}::SERVICE, {name}::STORES),").unwrap();
    }
    code.push_str("];\n\n/// Register each service `owners` gives to `server`.\n");
    code.push_str(
        "fn register_owned(registry: &mut Registry, owners: &ServiceOwners, context: &ServiceContext) {\n",
    );
    for name in &services {
        writeln!(
            code,
            "    if owners.owner({name}::SERVICE) == StoreOwner::Server {{\n        {name}::register(registry, context);\n    }}"
        )
        .unwrap();
    }
    code.push_str("}\n");
    fs::write(out.join("services_gen.rs"), code).unwrap();

    println!("cargo:rerun-if-changed=src/services");
    for module in &modules {
        println!("cargo:rerun-if-changed={}", module.path);
    }
}

struct Module {
    name: String,
    path: String,
    service: bool,
    /// The file exports `pub const STORES: &[StoreId]`.
    stores: bool,
}

/// The `.rs` files in `dir`, sorted by name.
fn modules(dir: &Path) -> Vec<Module> {
    let mut found: Vec<Module> = fs::read_dir(dir)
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
            let source = fs::read_to_string(&path).unwrap();
            let service = source.lines().any(|line| line.starts_with("pub const SERVICE: &str"));
            let stores =
                source.lines().any(|line| line.starts_with("pub const STORES: &[StoreId]"));
            assert!(!stores || service, "{} has STORES but no SERVICE", path.display());
            Module { name, path: path.to_str().unwrap().to_owned(), service, stores }
        })
        .collect();
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}
