use std::path::PathBuf;

use prost::Message;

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
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR"));
    std::fs::write(out.join("coc.v1.bin"), descriptors.encode_to_vec())
        .expect("write the coc-api descriptors");
    prost_build::Config::new()
        .enable_type_names()
        // Their fields keep the order they are given in.
        .extern_path(".google.protobuf.Struct", "crate::json::Struct")
        .extern_path(".google.protobuf.Value", "crate::json::Value")
        .extern_path(".google.protobuf.ListValue", "crate::json::ListValue")
        .compile_fds(descriptors)
        .expect("generate Rust types for coc-api protos");
}
