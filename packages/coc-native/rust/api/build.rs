use std::path::PathBuf;

fn main() {
    let proto_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../coc-api/proto");
    let mut files: Vec<PathBuf> = std::fs::read_dir(proto_root.join("coc/v1"))
        .expect("read coc-api proto dir")
        .map(|entry| entry.expect("proto dir entry").path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "proto"))
        .collect();
    files.sort();

    println!("cargo:rerun-if-changed={}", proto_root.display());
    let descriptors = protox::compile(&files, [&proto_root]).expect("compile coc-api protos");
    prost_build::Config::new()
        .compile_fds(descriptors)
        .expect("generate Rust types for coc-api protos");
}
