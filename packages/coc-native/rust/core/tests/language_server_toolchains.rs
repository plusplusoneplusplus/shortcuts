//! Java and C# support: which server and Java a machine starts, how CoC
//! installs them, and (ignored, needing the network, Java 21 and the .NET 10
//! SDK) the real servers answering for a small project.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use coc_native_core::language_servers::archive_install::install_archive;
use coc_native_core::language_servers::built_in_definitions_json;
use coc_native_core::language_servers::client_requests::DEFAULT_CLIENT_CAPABILITIES;
use coc_native_core::language_servers::connection::{LspClient, LspEvent, LspSpawnOptions};
use coc_native_core::language_servers::runtimes::{dispatch, NativeHost, Probe, RuntimeHost};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

fn preset(id: &str) -> Value {
    let presets: Vec<Value> = serde_json::from_str(built_in_definitions_json()).unwrap();
    presets.into_iter().find(|preset| preset["id"] == id).unwrap()
}

fn platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        _ => "linux",
    }
}

/// A context that sees nothing of this machine but `home` and `env`.
fn context(home: &Path, env: Value) -> Value {
    json!({
        "cwd": home, "hostPlatform": platform(), "platform": platform(), "env": env,
        "nodePath": "node", "homeDir": home, "dataDir": home.join("data"), "workspaceId": "ws",
    })
}

/// The file system with nothing outside `home`: toolchains installed on this
/// machine, such as a newer JDK, must not change what a test finds.
struct OnlyHome(PathBuf);

impl OnlyHome {
    fn holds(&self, path: &str) -> bool {
        // macOS temp folders are links, so real paths are spelled differently.
        let real = fs::canonicalize(&self.0).unwrap();
        Path::new(path).starts_with(&self.0) || Path::new(path).starts_with(real)
    }
}

impl RuntimeHost for OnlyHome {
    fn exists(&self, candidate: &str) -> Probe<bool> {
        Ok(self.holds(candidate) && NativeHost.exists(candidate)?)
    }
    fn read_json(&self, file: &str) -> Probe<Option<Json>> {
        if self.holds(file) {
            NativeHost.read_json(file)
        } else {
            Ok(None)
        }
    }
    fn read_file(&self, file: &str) -> Probe<Option<String>> {
        if self.holds(file) {
            NativeHost.read_file(file)
        } else {
            Ok(None)
        }
    }
    fn is_executable(&self, candidate: &str) -> Probe<bool> {
        Ok(self.holds(candidate) && NativeHost.is_executable(candidate)?)
    }
    fn realpath(&self, candidate: &str) -> Probe<Option<String>> {
        if self.holds(candidate) {
            NativeHost.realpath(candidate)
        } else {
            Ok(None)
        }
    }
    fn read_dir(&self, directory: &str) -> Probe<Vec<String>> {
        if self.holds(directory) {
            NativeHost.read_dir(directory)
        } else {
            Ok(Vec::new())
        }
    }
    fn resolve_bundled(&self, specifier: &str) -> Probe<Option<String>> {
        NativeHost.resolve_bundled(specifier)
    }
    fn resolve_symbols_binary(&self) -> Probe<Option<String>> {
        NativeHost.resolve_symbols_binary()
    }
    fn resolve_on_path(&self, command: &str) -> Option<Probe<Option<String>>> {
        NativeHost.resolve_on_path(command)
    }
    fn run_rustup_which(&self, root_path: &str, timeout_ms: u64) -> Option<Probe<Option<String>>> {
        NativeHost.run_rustup_which(root_path, timeout_ms)
    }
    fn is_rustup_proxy(&self, candidate: &str) -> Option<Probe<bool>> {
        NativeHost.is_rustup_proxy(candidate)
    }
}

fn ask_host(op: &str, request: &Value, host: &dyn RuntimeHost) -> Value {
    let reply = dispatch(op, &request.to_string(), host).unwrap();
    serde_json::from_str::<Value>(&reply).unwrap()["value"].clone()
}

/// Asks about a machine that holds only the request's `context` home.
fn ask(op: &str, request: Value) -> Value {
    let home = request["ctx"]["homeDir"].as_str().unwrap().into();
    ask_host(op, &request, &OnlyHome(home))
}

/// Asks about this machine.
fn ask_here(op: &str, request: Value) -> Value {
    ask_host(op, &request, &NativeHost)
}

fn executable(file: &Path) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, "").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

fn jdk(home: &Path, version: &str) -> String {
    let java = home.join("bin").join(if cfg!(windows) { "java.exe" } else { "java" });
    executable(&java);
    fs::write(home.join("release"), format!("JAVA_VERSION=\"{version}\"\n")).unwrap();
    java.to_string_lossy().into_owned()
}

fn args(runtime: &Value) -> Vec<String> {
    serde_json::from_value(runtime["args"].clone()).unwrap()
}

#[test]
fn java_runs_the_managed_install_on_a_new_enough_java() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let old = home.join("jdk17");
    jdk(&old, "17.0.2");
    let env = json!({ "javaHome": old, "path": old.join("bin") });
    let prepare = |root: &str| {
        ask(
            "prepare",
            json!({ "definition": preset("java"), "rootPath": root, "ctx": context(home, env.clone()) }),
        )
    };
    assert_eq!(prepare("/work/app")["runtimeLabel"], "Server: not installed");

    let launcher = "org.eclipse.equinox.launcher_1.7.0.jar";
    let plugins = home.join("data/language-servers/java/plugins");
    fs::create_dir_all(&plugins).unwrap();
    fs::write(plugins.join(launcher), "").unwrap();
    fs::write(plugins.join("org.eclipse.equinox.launcher.gtk_1.0.jar"), "").unwrap();

    // The newest JDK under a folder JDKs install into wins over an old JAVA_HOME.
    let sdkman = home.join(".sdkman/candidates/java");
    jdk(&sdkman.join("21.0.2-tem"), "21.0.2");
    let newest = jdk(&sdkman.join("25-tem"), "25");
    let runtime = prepare("/work/app");
    // As paths: Windows spells the separators in more than one way.
    assert_eq!(Path::new(runtime["command"].as_str().unwrap()), Path::new(&newest));
    assert_eq!(runtime["runtimeLabel"], "Server: installed by CoC");
    let first = args(&runtime);
    assert!(first.iter().any(|arg| arg.ends_with(launcher)), "{first:?}");
    assert!(first.contains(&"-Djdk.xml.totalEntitySizeLimit=0".to_owned()));
    assert!(first.contains(&"-Djava.import.generatesMetadataFilesAtProjectRoot=false".to_owned()));

    // Same folder name, different project: an index of its own.
    let second = args(&prepare("/other/app"));
    let data = |args: &[String]| args[args.iter().position(|a| a == "-data").unwrap() + 1].clone();
    assert_ne!(data(&first), data(&second));
    assert!(Path::new(&data(&first)).starts_with(home.join("data/repos/ws/java")));
}

#[test]
fn java_found_on_path_also_gets_its_own_data_folder() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let name = if cfg!(windows) { "jdtls.exe" } else { "jdtls" };
    executable(&home.join("bin").join(name));
    let env = json!({ "path": home.join("bin"), "pathext": ".EXE" });
    let runtime = ask(
        "prepare",
        json!({ "definition": preset("java"), "rootPath": "/work/app", "ctx": context(home, env) }),
    );
    assert_eq!(runtime["runtimeLabel"], "Server: system PATH");
    let args = args(&runtime);
    assert_eq!(args[0], "--jvm-arg=-Djava.import.generatesMetadataFilesAtProjectRoot=false");
    assert_eq!(args[1], "-data");
}

#[test]
fn installing_java_is_a_checked_download() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let java = home.join("jdk");
    jdk(&java, "21.0.1");
    let plan = |env: Value| {
        ask(
            "installer.plan",
            json!({ "dataDir": home.join("data"), "definitionId": "java", "ctx": context(home, env) }),
        )
    };
    let found = plan(json!({ "javaHome": java }));
    assert_eq!(found["kind"], "download");
    assert!(found["url"].as_str().unwrap().starts_with("https://download.eclipse.org/jdtls/"));
    assert_eq!(found["sha256"].as_str().unwrap().len(), 64);
}

#[test]
fn terraform_installs_a_pinned_release_for_each_platform() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    for (platform, name) in [("darwin", "darwin"), ("linux", "linux"), ("win32", "windows")] {
        let mut ctx = context(home, json!({}));
        ctx["platform"] = json!(platform);
        let plan = ask(
            "installer.plan",
            json!({ "dataDir": home.join("data"), "definitionId": "terraform", "ctx": ctx }),
        );
        assert_eq!(plan["kind"], "download");
        assert!(plan["url"].as_str().unwrap().contains(&format!("_{name}_")), "{plan}");
        assert_eq!(plan["sha256"].as_str().unwrap().len(), 64);
    }

    let name = if cfg!(windows) { "terraform-ls.exe" } else { "terraform-ls" };
    executable(&home.join("data/language-servers/terraform").join(name));
    let runtime = ask(
        "prepare",
        json!({
            "definition": preset("terraform"),
            "rootPath": "/work/app",
            "ctx": context(home, json!({ "pathext": ".EXE" })),
        }),
    );
    assert_eq!(runtime["runtimeLabel"], "Server: installed by CoC");
    assert_eq!(args(&runtime), ["serve"]);
}

#[test]
fn ruby_starts_from_its_own_gem_folder_only_when_coc_installed_it() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let name = if cfg!(windows) { "ruby-lsp.exe" } else { "ruby-lsp" };
    let root = home.join("data/language-servers/ruby");
    executable(&root.join("bin").join(name));
    executable(&home.join("bin").join(name));
    let prepare = |env: Value| {
        let ctx = context(home, env);
        ask("prepare", json!({ "definition": preset("ruby"), "rootPath": "/work/app", "ctx": ctx }))
    };

    let managed = prepare(json!({ "pathext": ".EXE" }));
    assert_eq!(managed["runtimeLabel"], "Server: installed by CoC");
    assert_eq!(managed["envAdd"][0][0], "GEM_HOME");
    assert_eq!(Path::new(managed["envAdd"][0][1].as_str().unwrap()), root);
    assert_eq!(managed["pullDiagnostics"], true);

    let found = prepare(json!({ "path": home.join("bin"), "pathext": ".EXE" }));
    assert_eq!(found["runtimeLabel"], "Server: system PATH");
    assert!(found.get("envAdd").is_none(), "{found}");
}

#[test]
fn csharp_installs_a_pinned_roslyn_and_is_asked_for_diagnostics() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let bin = home.join("bin");
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    executable(&bin.join(format!("dotnet{suffix}")));
    let env = json!({ "path": bin, "pathext": ".EXE" });
    let command = ask(
        "installer.buildCommand",
        json!({ "definitionId": "csharp", "root": home, "ctx": context(home, env.clone()) }),
    );
    let install = args(&command);
    assert_eq!(install[4..6], ["roslyn-language-server", "--version"]);

    executable(&bin.join(format!("roslyn-language-server{suffix}")));
    let runtime = ask(
        "prepare",
        json!({ "definition": preset("csharp"), "rootPath": "/r", "ctx": context(home, env) }),
    );
    assert_eq!(runtime["pullDiagnostics"], true);
    assert_eq!(args(&runtime), ["--stdio", "--autoLoadProjects", "--telemetryLevel", "off"]);
}

#[test]
fn a_dotnet_shim_on_windows_is_replaced_by_its_program() {
    let dir = tempfile::tempdir().unwrap();
    // Windows path rules only work on Windows' own file system.
    if !cfg!(windows) {
        return;
    }
    let home = dir.path();
    let program = home.join("bin/.store/x/roslyn-language-server.exe");
    executable(&program);
    fs::write(
        home.join("bin/roslyn-language-server.cmd"),
        "@echo off\r\n\"%~dp0.store\\x\\roslyn-language-server.exe\" %*\r\n",
    )
    .unwrap();
    let env = json!({ "path": home.join("bin"), "pathext": ".EXE;.CMD" });
    let runtime = ask(
        "prepare",
        json!({ "definition": preset("csharp"), "rootPath": "C:\\r", "ctx": context(home, env) }),
    );
    let command = runtime["command"].as_str().unwrap();
    assert_eq!(fs::canonicalize(command).unwrap(), fs::canonicalize(program).unwrap());
}

/// `bin/tool` (executable) and `plugins/x.jar`, gzipped.
const ARCHIVE: &str =
    "1f8b0800000000000203edd4b10ec22014405166bfa2c65da0f2e07beca2354d6ba44dfc7cd1cd6a\
    dca089bd67818d840baf697bad3233491079adc97cfdb2f7624555a20a98e278bca523d53a35a9ff\
    380cdda2fd6d3deb1f9cb5aa32f4cf6eb7d5cf2710cf1b8515ba76d3a9eda35ef4ff7fec83ab3df3\
    bf64fffbfe92ae215f7fefdc8ffeeebdbf35072fccff125275263f00000000000000000000fc8107\
    6a6211c900280000";
const ARCHIVE_SHA256: &str = "55668d83f82917a2cc14a43419e16e48ae112079b6e623e9f1b5403a0802516f";

/// Serves the archive once per call and returns its URL.
fn serve_archive() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/server.tar.gz", listener.local_addr().unwrap());
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let _ = stream.read(&mut [0; 4096]);
        let body: Vec<u8> = (0..ARCHIVE.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&ARCHIVE[i..i + 2], 16).unwrap())
            .collect();
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(head.as_bytes()).unwrap();
        stream.write_all(&body).unwrap();
    });
    url
}

#[test]
fn an_archive_install_replaces_the_old_one_only_when_the_checksum_matches() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("java");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("old"), "").unwrap();
    let target = root.to_string_lossy();

    let error = install_archive(&serve_archive(), &"0".repeat(64), &target).unwrap_err();
    assert!(error.contains("checksum"), "{error}");
    assert!(root.join("old").exists());

    install_archive(&serve_archive(), ARCHIVE_SHA256, &target).unwrap();
    assert!(!root.join("old").exists());
    assert_eq!(fs::read_to_string(root.join("plugins/x.jar")).unwrap(), "jar\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(root.join("bin/tool")).unwrap().permissions().mode();
        assert_ne!(mode & 0o111, 0);
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1, "no staging folder is left");
}

/// Installs a server for real, opens `file` in `project` and waits until it
/// reports `error` and answers a definition at `at` in `target`.
fn check_real_server(
    id: &str,
    project: &Path,
    file: &str,
    at: (u32, u32),
    target: &str,
    error: &str,
) {
    let data = tempfile::tempdir().unwrap();
    let env = json!({
        "path": std::env::var("PATH").unwrap(), "javaHome": std::env::var("JAVA_HOME").ok(),
    });
    let mut ctx = context(data.path(), env);
    ctx["dataDir"] = json!(data.path());
    let plan = ask_here(
        "installer.plan",
        json!({ "dataDir": data.path(), "definitionId": id, "ctx": ctx }),
    );
    let started = Instant::now();
    if plan["kind"] == "download" {
        let text = |key: &str| plan[key].as_str().unwrap();
        install_archive(text("url"), text("sha256"), text("root")).unwrap();
    } else {
        fs::create_dir_all(plan["binDir"].as_str().unwrap()).unwrap();
        let command = &plan["command"];
        let output = Command::new(command["command"].as_str().unwrap())
            .args(args(command))
            .envs(
                serde_json::from_value::<Vec<(String, String)>>(command["envAdd"].clone()).unwrap(),
            )
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
    }
    println!("{id}: installed in {:?}", started.elapsed());

    let runtime =
        ask_here("prepare", json!({ "definition": preset(id), "rootPath": project, "ctx": ctx }));
    let (tx, rx) = mpsc::channel();
    let options = LspSpawnOptions {
        command: runtime["command"].as_str().unwrap().to_owned(),
        args: args(&runtime),
        cwd: Some(project.to_string_lossy().into_owned()),
        env: runtime.get("envAdd").map(|added| {
            let added: Vec<(String, String)> = serde_json::from_value(added.clone()).unwrap();
            std::env::vars().chain(added).collect()
        }),
    };
    let client = LspClient::spawn(&options, 120_000.0, move |events| {
        for event in events {
            let _ = tx.send(event);
        }
    })
    .unwrap();
    if runtime["pullDiagnostics"] == true {
        client.enable_pull_diagnostics();
    }
    let started = Instant::now();
    let uri = |path: &Path| format!("file://{}", path.display());
    let capabilities: Value = serde_json::from_str(DEFAULT_CLIENT_CAPABILITIES).unwrap();
    let initialize = json!({
        "processId": null, "rootUri": uri(project), "capabilities": capabilities,
        "workspaceFolders": [{ "uri": uri(project), "name": "project" }],
    });
    client.request("initialize", Some(&initialize.to_string()), None, true).unwrap();
    let document = uri(&project.join(file));
    let position = json!({
        "textDocument": { "uri": document }, "position": { "line": at.0, "character": at.1 },
    });
    let (mut reported, mut defined, mut asked) = (false, false, None);
    let mut opened = false;
    while !(reported && defined) {
        assert!(started.elapsed() < Duration::from_secs(300), "{id}: {reported} {defined}");
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(LspEvent::Result { result, .. }) if !opened => {
                assert!(result.is_some());
                println!("{id}: initialized in {:?}", started.elapsed());
                client.notify("initialized", Some("{}")).unwrap();
                let text = fs::read_to_string(project.join(file)).unwrap();
                let open = json!({ "textDocument": {
                    "uri": document, "languageId": id, "version": 1, "text": text,
                } });
                client.notify("textDocument/didOpen", Some(&open.to_string())).unwrap();
                opened = true;
            }
            Ok(LspEvent::Result { result, .. }) => {
                asked = None;
                if result.is_some_and(|locations| locations.contains(target)) && !defined {
                    println!("{id}: definition after {:?}", started.elapsed());
                    defined = true;
                }
            }
            Ok(LspEvent::Notification { method, params: Some(params) })
                if method == "textDocument/publishDiagnostics"
                    && params.contains(file)
                    && params.contains(error)
                    && !reported =>
            {
                println!("{id}: error after {:?}", started.elapsed());
                reported = true;
            }
            Ok(LspEvent::Request { id, method, params }) => {
                let params: Value =
                    params.map_or(Value::Null, |p| serde_json::from_str(&p).unwrap());
                let items = params["items"].as_array().map_or(0, Vec::len);
                let answer = match method.as_str() {
                    "workspace/configuration" => json!(vec![Value::Null; items]),
                    _ => Value::Null,
                };
                client.respond(&id, &answer.to_string()).unwrap();
            }
            Ok(LspEvent::Exit { how }) => panic!("{id} exited: {how}\n{}", client.stderr()),
            Err(RecvTimeoutError::Timeout) if opened && !defined && asked.is_none() => {
                let request = client.request(
                    "textDocument/definition",
                    Some(&position.to_string()),
                    None,
                    true,
                );
                asked = Some(request.unwrap());
            }
            _ => {}
        }
    }
    client.kill(coc_native_core::child_process::SIGKILL);
}

fn write(project: &Path, file: &str, text: &str) {
    let file = project.join(file);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, text).unwrap();
}

#[test]
#[ignore = "downloads the server; needs Java 21"]
fn real_java_server() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path();
    write(
        project,
        "pom.xml",
        r#"<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>
<groupId>demo</groupId><artifactId>demo</artifactId><version>1</version></project>"#,
    );
    write(
        project,
        "src/main/java/demo/Greeter.java",
        "package demo;\npublic class Greeter { public String hello() { return \"\"; } }\n",
    );
    let main = "src/main/java/demo/Main.java";
    write(
        project,
        main,
        "package demo;\nclass Main {\n  String text = new Greeter().hello();\n  int bad = \"text\";\n}\n",
    );
    check_real_server("java", project, main, (2, 32), "Greeter.java", "cannot convert");
    let names: Vec<_> = fs::read_dir(project)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert!(!names.iter().any(|name| name.starts_with('.')), "{names:?}");
}

#[test]
#[ignore = "downloads the server; needs the .NET 10 SDK"]
fn real_csharp_server() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path();
    let csproj = |extra: &str| {
        format!(
            r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>{extra}</Project>"#
        )
    };
    write(project, "Lib/Lib.csproj", &csproj(""));
    write(
        project,
        "Lib/Greeter.cs",
        "namespace Lib;\npublic class Greeter { public string Hello() => \"\"; }\n",
    );
    let reference = r#"<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>"#;
    write(project, "App/App.csproj", &csproj(reference));
    write(
        project,
        "App/Main.cs",
        "class Main {\n  string text = new Lib.Greeter().Hello();\n  int bad = \"text\";\n}\n",
    );
    check_real_server("csharp", project, "App/Main.cs", (1, 36), "Greeter.cs", "CS0029");
}

#[test]
#[ignore = "downloads the server; needs Go"]
fn real_go_server() {
    let dir = tempfile::tempdir().unwrap();
    // gopls answers with real paths; macOS temp folders are links.
    let project = &fs::canonicalize(dir.path()).unwrap();
    write(project, "go.mod", "module demo\n\ngo 1.21\n");
    write(project, "greet/greet.go", "package greet\n\nfunc Hello() string { return \"\" }\n");
    let main = "package main\n\nimport \"demo/greet\"\n\nfunc main() {\n\ttext := greet.Hello()\n\tvar bad int = \"text\"\n\t_, _ = text, bad\n}\n";
    write(project, "main.go", main);
    check_real_server("go", project, "main.go", (5, 17), "greet.go", "cannot use");
}

#[test]
#[ignore = "downloads the server"]
fn real_terraform_server() {
    let dir = tempfile::tempdir().unwrap();
    let project = &fs::canonicalize(dir.path()).unwrap();
    write(project, "variables.tf", "variable \"region\" {\n  type = string\n}\n");
    write(project, "main.tf", "locals {\n  here = var.region\n  bad  = var.missing\n}\n");
    check_real_server(
        "terraform",
        project,
        "main.tf",
        (1, 15),
        "variables.tf",
        "No declaration found",
    );
}

#[test]
#[ignore = "downloads the server; needs npm"]
fn real_php_server() {
    let dir = tempfile::tempdir().unwrap();
    let project = &fs::canonicalize(dir.path()).unwrap();
    write(project, "greet.php", "<?php\nfunction hello(): string { return ''; }\n");
    write(project, "main.php", "<?php\necho hello();\necho missing();\n");
    check_real_server("php", project, "main.php", (1, 6), "greet.php", "Undefined function");
}

#[test]
#[ignore = "downloads the server; needs RubyGems"]
fn real_ruby_server() {
    let dir = tempfile::tempdir().unwrap();
    let project = &fs::canonicalize(dir.path()).unwrap();
    write(project, "greeter.rb", "class Greeter\n  def hello = ''\nend\n");
    write(project, "main.rb", "Greeter.new\ndef broken(\n");
    check_real_server("ruby", project, "main.rb", (0, 2), "greeter.rb", "expected");
}

#[test]
#[ignore = "downloads the server; needs npm"]
fn real_shell_server() {
    let dir = tempfile::tempdir().unwrap();
    let project = &fs::canonicalize(dir.path()).unwrap();
    write(project, "lib.sh", "hello() { echo hi; }\n");
    write(project, "main.sh", "#!/bin/bash\n. ./lib.sh\nhello\nif true; then\n");
    check_real_server("shell", project, "main.sh", (2, 1), "lib.sh", "");
}
