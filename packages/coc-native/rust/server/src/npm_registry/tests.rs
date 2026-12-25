use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::*;

/// A tarball as `npm pack` makes one: every file under `package/`.
fn pack(files: &[(&str, &str, u32)]) -> Vec<u8> {
    let mut tar = tar::Builder::new(Vec::new());
    for (name, text, mode) in files {
        let mut header = tar::Header::new_gnu();
        header.set_size(text.len() as u64);
        header.set_mode(*mode);
        header.set_cksum();
        tar.append_data(&mut header, format!("package/{name}"), text.as_bytes()).unwrap();
    }
    let tar = tar.into_inner().unwrap();
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    std::io::Write::write_all(&mut gz, &tar).unwrap();
    gz.finish().unwrap()
}

/// A tarball with an entry named as given, without the `package/` rules.
fn pack_raw(name: &str) -> Vec<u8> {
    let mut header = tar::Header::new_gnu();
    header.set_size(1);
    header.set_mode(0o644);
    // `append_data` refuses `..`; write the name into the header itself.
    let bytes = name.as_bytes();
    header.as_old_mut().name[..bytes.len()].copy_from_slice(bytes);
    header.set_cksum();
    let mut tar = tar::Builder::new(Vec::new());
    tar.append(&header, &b"x"[..]).unwrap();
    let tar = tar.into_inner().unwrap();
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    std::io::Write::write_all(&mut gz, &tar).unwrap();
    gz.finish().unwrap()
}

fn sri(tarball: &[u8]) -> String {
    format!("sha512-{}", BASE64_STANDARD.encode(Sha512::digest(tarball)))
}

/// A registry on loopback: metadata by `name/version`, tarballs by path.
#[derive(Clone, Default)]
struct Fake {
    about: Arc<Mutex<HashMap<String, Value>>>,
    files: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    downloads: Arc<AtomicUsize>,
}

impl Fake {
    /// Publish `name@version`; `about` adds fields such as `dependencies`.
    fn publish(&self, url: &str, name: &str, version: &str, about: Value, tarball: Vec<u8>) {
        let path = format!("/tarballs/{}-{version}.tgz", name.replace('/', "-"));
        let mut about = about;
        about["name"] = json!(name);
        about["version"] = json!(version);
        about["dist"] = json!({ "tarball": format!("{url}{path}"), "integrity": sri(&tarball) });
        let key = format!("/{}/{version}", name.replace('/', "%2f"));
        self.about.lock().unwrap().insert(key, about);
        self.files.lock().unwrap().insert(path, tarball);
    }

    fn tag(&self, name: &str, tag: &str, version: &str) {
        let mut about = self.about.lock().unwrap();
        let key = |v: &str| format!("/{}/{v}", name.replace('/', "%2f"));
        let published = about[&key(version)].clone();
        about.insert(key(tag), published);
    }

    async fn serve(self) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                let fake = self.clone();
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buf = [0; 4096];
                    while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                        let Ok(n) = socket.read(&mut buf).await else { return };
                        if n == 0 {
                            return;
                        }
                        request.extend_from_slice(&buf[..n]);
                    }
                    let line = String::from_utf8_lossy(&request);
                    let path = line.split(' ').nth(1).unwrap_or_default().to_owned();
                    let body = if let Some(about) = fake.about.lock().unwrap().get(&path) {
                        Some(about.to_string().into_bytes())
                    } else {
                        let file = fake.files.lock().unwrap().get(&path).cloned();
                        if file.is_some() {
                            fake.downloads.fetch_add(1, Ordering::SeqCst);
                        }
                        file
                    };
                    let (status, body) = match body {
                        Some(body) => ("200 OK", body),
                        None => ("404 Not Found", b"{}".to_vec()),
                    };
                    let head = format!(
                        "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&body).await;
                });
            }
        });
        url
    }
}

fn linux_x64() -> Platform {
    Platform { os: "linux".into(), cpu: "x64".into(), libc: Some("glibc".into()) }
}

/// A Codex-like package: an SDK on `latest`, its CLI at an exact version,
/// and the CLI's native builds as `npm:` aliases of platform versions.
async fn codex_like(fake: &Fake) -> String {
    let url = fake.clone().serve().await;
    let sdk = pack(&[("package.json", r#"{"version":"1.2.0"}"#, 0o644)]);
    fake.publish(&url, "@x/sdk", "1.2.0", json!({ "dependencies": { "@x/cli": "1.2.0" } }), sdk);
    fake.tag("@x/sdk", "latest", "1.2.0");
    let about = r#"{"version":"1.2.0"}"#;
    let cli = pack(&[("package.json", about, 0o644), ("bin/cli.js", "js", 0o755)]);
    let natives = json!({
        "@x/cli-linux-x64": "npm:@x/cli@1.2.0-linux-x64",
        "@x/cli-darwin-arm64": "npm:@x/cli@1.2.0-darwin-arm64",
    });
    fake.publish(&url, "@x/cli", "1.2.0", json!({ "optionalDependencies": natives }), cli);
    for (os, cpu) in [("linux", "x64"), ("darwin", "arm64")] {
        let version = format!("1.2.0-{os}-{cpu}");
        let about = format!(r#"{{"version":"{version}"}}"#);
        let native = pack(&[("package.json", &about, 0o644), ("vendor/bin/cli", os, 0o755)]);
        fake.publish(&url, "@x/cli", &version, json!({ "os": [os], "cpu": [cpu] }), native);
    }
    url
}

#[tokio::test]
async fn installs_a_package_with_its_dependencies_where_npm_puts_them() {
    let fake = Fake::default();
    let url = codex_like(&fake).await;
    let dir = tempfile::tempdir().unwrap();
    let node_modules = dir.path().join("node_modules");
    let registry = Registry::new(url).unwrap();
    install(&registry, &node_modules, "@x/sdk", &linux_x64()).await.unwrap();

    assert!(node_modules.join("@x/sdk/package.json").is_file());
    assert!(node_modules.join("@x/cli/bin/cli.js").is_file());
    let native = node_modules.join("@x/cli-linux-x64/vendor/bin/cli");
    assert_eq!(std::fs::read_to_string(&native).unwrap(), "linux");
    assert!(!node_modules.join("@x/cli-darwin-arm64").exists(), "only this computer's build");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&native).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o755);
    }
    let left: Vec<_> = std::fs::read_dir(&node_modules).unwrap().flatten().collect();
    let names: Vec<_> = left.iter().map(|entry| entry.file_name()).collect();
    assert_eq!(names, ["@x"], "no staging folder is left");

    // Installed again, what is there at the wanted version is kept.
    let before = fake.downloads.load(Ordering::SeqCst);
    install(&registry, &node_modules, "@x/sdk@1.2.0", &linux_x64()).await.unwrap();
    assert_eq!(fake.downloads.load(Ordering::SeqCst), before);
}

#[tokio::test]
async fn replaces_another_version_in_place() {
    let fake = Fake::default();
    let url = fake.clone().serve().await;
    let tarball = pack(&[("package.json", r#"{"version":"2.0.0"}"#, 0o644)]);
    fake.publish(&url, "tool", "2.0.0", json!({}), tarball);
    let dir = tempfile::tempdir().unwrap();
    let old = dir.path().join("node_modules/tool");
    std::fs::create_dir_all(&old).unwrap();
    std::fs::write(old.join("package.json"), r#"{"version":"1.0.0"}"#).unwrap();
    std::fs::write(old.join("stale.txt"), "old").unwrap();

    let registry = Registry::new(url).unwrap();
    install(&registry, &dir.path().join("node_modules"), "tool@2.0.0", &linux_x64()).await.unwrap();
    assert_eq!(installed_version(&old).as_deref(), Some("2.0.0"));
    assert!(!old.join("stale.txt").exists());
}

#[tokio::test]
async fn a_tarball_that_does_not_match_its_hash_is_refused_and_nothing_changes() {
    let fake = Fake::default();
    let url = fake.clone().serve().await;
    fake.publish(&url, "tool", "1.0.0", json!({}), pack(&[("package.json", "{}", 0o644)]));
    // The registry now serves other bytes than it published the hash of.
    let path = "/tarballs/tool-1.0.0.tgz".to_owned();
    fake.files.lock().unwrap().insert(path, pack(&[("package.json", "{\"evil\":1}", 0o644)]));

    let dir = tempfile::tempdir().unwrap();
    let node_modules = dir.path().join("node_modules");
    let registry = Registry::new(url).unwrap();
    let error = install(&registry, &node_modules, "tool@1.0.0", &linux_x64()).await.unwrap_err();
    assert!(error.contains("does not match its published sha512 hash"), "{error}");
    assert_eq!(std::fs::read_dir(&node_modules).unwrap().count(), 0);
}

#[tokio::test]
async fn what_it_cannot_resolve_fails_with_the_reason() {
    let fake = Fake::default();
    let url = fake.clone().serve().await;
    let tarball = pack(&[("package.json", "{}", 0o644)]);
    fake.publish(
        &url,
        "ranged",
        "1.0.0",
        json!({ "dependencies": { "dep": "^2.0.0" } }),
        tarball.clone(),
    );
    fake.publish(&url, "mac-only", "1.0.0", json!({ "os": ["darwin"] }), tarball);
    let dir = tempfile::tempdir().unwrap();
    let node_modules = dir.path().join("node_modules");
    let registry = Registry::new(url).unwrap();

    let error = install(&registry, &node_modules, "ranged@1.0.0", &linux_x64()).await.unwrap_err();
    assert_eq!(error, "dep wants ^2.0.0, which is not one exact version");
    let error =
        install(&registry, &node_modules, "mac-only@1.0.0", &linux_x64()).await.unwrap_err();
    assert_eq!(error, "mac-only@1.0.0 does not run on linux-x64");
    let error = install(&registry, &node_modules, "missing@1.0.0", &linux_x64()).await.unwrap_err();
    assert!(error.ends_with("/missing/1.0.0 answered 404"), "{error}");
    assert!(!node_modules.join("ranged").exists());
}

#[test]
fn a_tarball_path_outside_its_package_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let error =
        unpack(pack_raw("package/../../escape.txt").as_slice(), &dir.path().join("p")).unwrap_err();
    assert!(error.contains("outside its package"), "{error}");
    assert!(!dir.path().join("escape.txt").exists());
}

#[test]
fn reads_specs_and_platform_fields_as_npm_does() {
    assert_eq!(parse_spec("@x/sdk"), ("@x/sdk".into(), "latest".into()));
    assert_eq!(parse_spec("@x/sdk@1.2.0"), ("@x/sdk".into(), "1.2.0".into()));
    assert_eq!(parse_spec("tool@next"), ("tool".into(), "next".into()));
    assert_eq!(
        wanted("a", "npm:@x/cli@1.2.0-linux-x64").unwrap(),
        ("@x/cli".into(), "1.2.0-linux-x64".into())
    );
    assert!(wanted("a", "latest").is_err());
    assert!(wanted("a", "file:../x").is_err());

    let here = linux_x64();
    assert!(here.runs(&json!({})));
    assert!(here.runs(&json!({ "os": ["linux", "darwin"], "cpu": ["x64"] })));
    assert!(!here.runs(&json!({ "os": ["darwin"] })));
    assert!(!here.runs(&json!({ "cpu": ["!x64"] })));
    assert!(here.runs(&json!({ "os": ["!win32"] })));
    assert!(!here.runs(&json!({ "libc": ["musl"] })));
    let musl = Platform { libc: Some("musl".into()), ..linux_x64() };
    assert!(musl.runs(&json!({ "libc": ["musl"] })));
    let mac = Platform { os: "darwin".into(), cpu: "arm64".into(), libc: None };
    assert!(mac.runs(&json!({ "os": ["darwin"], "libc": ["glibc"] })));

    assert!(folder_in(Path::new("/n"), "../x").is_err());
    assert!(folder_in(Path::new("/n"), "@x/../y").is_err());
    assert!(folder_in(Path::new("/n"), "@x/cli").is_ok());
}

/// The real registry, by hand: `cargo test -p coc-server --lib npm_registry -- --ignored`
/// (or the one `npm_config_registry` names). Installs what Settings installs
/// for Codex and Claude into a temporary folder and starts both programs.
#[tokio::test]
#[ignore = "downloads the real agents from the npm registry"]
async fn installs_the_real_agents() {
    let dir = tempfile::tempdir().unwrap();
    let node_modules = dir.path().join("node_modules");
    let named = std::env::var("npm_config_registry").ok();
    let registry = Registry::new(registry(named.as_deref())).unwrap();
    let platform = Platform::this();
    install(&registry, &node_modules, "@openai/codex-sdk", &platform).await.unwrap();
    let codex = crate::codex_provider::find_codex(&node_modules.join("x")).unwrap();
    let claude_package = crate::own_providers::claude_packages().unwrap().remove(0);
    let spec = format!("{claude_package}@{}", crate::own_providers::CLAUDE_VERSION);
    install(&registry, &node_modules, &spec, &platform).await.unwrap();
    let program = if cfg!(windows) { "claude.exe" } else { "claude" };
    let claude = node_modules.join(&claude_package).join(program);
    for program in [codex, claude] {
        let ran = std::process::Command::new(&program).arg("--version").output().unwrap();
        assert!(ran.status.success(), "{}: {ran:?}", program.display());
    }
}
