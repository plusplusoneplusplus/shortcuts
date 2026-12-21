fn main() {
    // napi-rs writes this crate's `#[napi]` type definitions only while it
    // compiles. When the CLI starts a new type-def cache folder (any change to
    // the cargo dependency graph), it sets NAPI_FORCE_BUILD_COC_BASE so this
    // crate recompiles and its ErrorCode and path helpers reach the bindings.
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=NAPI_TYPE_DEF_TMP_FOLDER");
    println!("cargo:rerun-if-env-changed=NAPI_FORCE_BUILD_COC_BASE");
}
