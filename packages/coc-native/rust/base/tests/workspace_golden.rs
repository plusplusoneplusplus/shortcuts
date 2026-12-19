//! Parity with the TypeScript helpers this crate replaced: `golden.json` was
//! generated from `coc-core`'s `platform/` before the port (see
//! `fixtures/workspace/generate-golden.cjs`).

use coc_base::paths::*;
use coc_base::workspace::*;
use serde_json::{json, Value};

fn golden() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/workspace/golden.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// Run `f` over every case of `list`, comparing with `expect` (or the error
/// message). Cases marked `hostPaths` rely on POSIX `path` and skip Windows.
fn check(list: &Value, f: impl Fn(&Value) -> Result<Value, String>) {
    let cases = list.as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let input = &case["input"];
        if cfg!(windows) && input["hostPaths"] == json!(true) {
            continue;
        }
        let got = f(input);
        match case.get("error") {
            Some(message) => {
                assert_eq!(got, Err(message.as_str().unwrap().to_owned()), "input {input}")
            }
            None => assert_eq!(got, Ok(case["expect"].clone()), "input {input}"),
        }
    }
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn opt(v: &Value) -> Option<&str> {
    v.as_str()
}

fn host(input: &Value) -> Host {
    Host { win32: input["win32"].as_bool().unwrap(), default_distro: None }
}

fn ctx_json(c: &ExecutionContext) -> Value {
    match c {
        ExecutionContext::Windows { working_directory } => match working_directory {
            Some(w) => json!({"kind": "windows", "workingDirectory": w}),
            None => json!({"kind": "windows"}),
        },
        ExecutionContext::Wsl { linux_working_directory, distro, original_working_directory } => {
            let mut v = json!({
                "kind": "wsl",
                "linuxWorkingDirectory": linux_working_directory,
                "originalWorkingDirectory": original_working_directory,
            });
            if let Some(d) = distro {
                v["distro"] = json!(d);
            }
            v
        }
    }
}

fn err(e: WorkspaceError) -> String {
    e.0
}

fn strs(v: &Value) -> Vec<&str> {
    v.as_array().unwrap().iter().map(s).collect()
}

#[test]
fn path_utils_match() {
    let g = golden();
    let pu = &g["pathUtils"];
    let on = |name: &str, f: &dyn Fn(&str) -> Value| check(&pu[name], |i| Ok(f(s(i))));
    on("toForwardSlashes", &|p| json!(to_forward_slashes(p)));
    on("isWindowsDrivePath", &|p| json!(is_windows_drive_path(p)));
    on("isLinuxAbsolutePath", &|p| json!(is_linux_absolute_path(p)));
    on("isWslUncPath", &|p| json!(is_wsl_unc_path(p)));
    on("getWslUncRoot", &|p| json!(get_wsl_unc_root(p)));
    on("parseWslUncPath", &|p| {
        json!(parse_wsl_unc_path(p).map(|u| json!({"distro": u.distro, "linuxPath": u.linux_path})))
    });
    on("trimTrailingPathSeparators", &|p| json!(trim_trailing_path_separators(p)));
    on("windowsPathToWslPath", &|p| json!(windows_path_to_wsl_path(p)));
    on("toNativePath", &|p| json!(to_native_path(p)));
    check(&pu["toWslUncPath"], |i| Ok(json!(to_wsl_unc_path(s(&i[0]), opt(&i[1])))));
}

#[test]
fn resolve_context_matches() {
    check(&golden()["resolveContext"], |i| Ok(ctx_json(&host(i).resolve_context(opt(&i["path"])))));
}

#[test]
fn translate_for_execution_matches() {
    check(&golden()["translateForExecution"], |i| {
        let context = Host::default().resolve_context(Some(s(&i["ctx"])));
        translate_for_execution(s(&i["target"]), &context).map(|p| json!(p)).map_err(err)
    });
}

#[test]
fn host_filesystem_translation_matches() {
    check(&golden()["hostFilesystem"], |i| {
        let h = host(i);
        let context = opt(&i["ctx"]).map(|c| h.resolve_context(Some(c)));
        h.translate_for_host_filesystem(s(&i["target"]), context.as_ref())
            .map(|p| json!(p))
            .map_err(err)
    });
}

#[test]
fn path_resolution_matches() {
    let g = golden();
    check(&g["resolveIn"], |i| {
        Ok(json!(host(i).resolve_path_in_context(s(&i["base"]), &strs(&i["segments"]))))
    });
    check(&g["resolveHostFilesystem"], |i| {
        host(i)
            .resolve_path_for_host_filesystem(s(&i["base"]), &strs(&i["segments"]))
            .map(|p| json!(p))
            .map_err(err)
    });
    check(&g["normalizeExecutionPath"], |i| {
        Ok(json!(host(i).normalize_execution_path(s(&i["path"]))))
    });
    check(&g["isWslPath"], |i| Ok(json!(host(i).is_wsl_path(s(&i["path"])))));
}

#[test]
fn is_within_directory_matches() {
    check(&golden()["isWithinDirectory"], |i| {
        Ok(json!(host(i).is_within_directory(s(&i["target"]), s(&i["base"]))))
    });
}

#[test]
fn wsl_command_helpers_match() {
    let g = golden();
    check(&g["buildWslCommandArgs"], |i| {
        Ok(json!(build_wsl_command_args(s(&i["linux"]), opt(&i["distro"]), &strs(&i["argv"]))))
    });
    check(&g["normalizeWslExecutionPath"], |i| {
        Ok(json!(normalize_wsl_execution_path(s(&i["linux"]), opt(&i["distro"]))))
    });
    check(&g["wslExecutablePath"], |i| wsl_executable_path(opt(i)).map(|p| json!(p)).map_err(err));
    check(&g["parseDefaultWslDistro"], |i| Ok(json!(parse_default_wsl_distro(s(i)))));
}

#[test]
fn default_distro_fills_bare_linux_paths_on_windows() {
    let h = Host { win32: true, default_distro: Some("Ubuntu".into()) };
    assert_eq!(h.normalize_execution_path("/home/x"), "wsl://ubuntu/home/x");
    assert_eq!(
        h.translate_for_host_filesystem("/home/x", None).unwrap(),
        "\\\\wsl$\\Ubuntu\\home\\x"
    );
    // Same distro named on one side, unresolved on the other: denied.
    let cold = Host { win32: true, default_distro: None };
    assert!(!cold.is_within_directory("/home/x/y", "\\\\wsl$\\Ubuntu\\home\\x"));
    assert!(h.is_within_directory("/home/x/y", "\\\\wsl$\\Ubuntu\\home\\x"));
}
