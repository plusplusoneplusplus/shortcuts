use std::os::unix::fs::PermissionsExt;

use super::*;

const OLD: &str = "coc-server-1.0.0-old";

/// An install with the version [`OLD`] in use.
fn install() -> (tempfile::TempDir, Install) {
    let dir = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(dir.path()).unwrap();
    write_coc(&root.join(OLD), "echo 1.0.0");
    symlink(OLD, &root.join(CURRENT)).unwrap();
    let install = Install::of(&root.join(OLD)).unwrap();
    (dir, install)
}

fn write_coc(folder: &Path, script: &str) {
    fs::create_dir_all(folder).unwrap();
    let coc = folder.join("coc");
    // Another program than the one it may replace: that one can be running.
    let _ = fs::remove_file(&coc);
    fs::write(&coc, format!("#!/bin/sh\n{script}\n")).unwrap();
    fs::set_permissions(&coc, fs::Permissions::from_mode(0o755)).unwrap();
}

fn in_use(install: &Install) -> PathBuf {
    fs::read_link(install.root.join(CURRENT)).unwrap()
}

#[test]
fn a_new_version_goes_beside_the_old_one_and_is_then_in_use() {
    let (dir, install) = install();
    let staging = dir.path().join("staging");
    write_coc(&staging.join("new"), "echo 2.0.0-beta.1");
    let version = version_of(&staging.join("new")).unwrap();
    let folder = install.put(&staging.join("new"), &version).unwrap();
    assert!(folder.starts_with("coc-server-2.0.0-beta.1-"), "{folder}");
    assert_eq!(in_use(&install), Path::new(OLD), "not before it is there");
    assert_eq!(install.switch_to(&folder, &staging).unwrap(), OLD);
    assert_eq!(in_use(&install), Path::new(&folder));
    assert_eq!(version_of(&install.root.join(CURRENT)).unwrap(), "2.0.0-beta.1");
    assert_eq!(version_of(&install.root.join(OLD)).unwrap(), "1.0.0");
    // The same again, and another build that says it is the same.
    write_coc(&staging.join("again"), "echo 2.0.0-beta.1");
    assert_eq!(install.put(&staging.join("again"), &version).unwrap(), folder);
    assert_eq!(install.switch_to(&folder, &staging).unwrap(), folder);
    write_coc(&staging.join("again"), "echo 2.0.0-beta.1 # other");
    let error = install.put(&staging.join("again"), &version).unwrap_err();
    assert!(error.contains("another build of CoC 2.0.0-beta.1"), "{error}");
}

#[test]
fn needs_the_link_to_the_version_in_use() {
    let dir = tempfile::tempdir().unwrap();
    let error = Install::of(&dir.path().join(OLD)).map(|_| ()).unwrap_err();
    assert!(error.contains(&format!("ln -s {OLD} ")), "{error}");
    fs::create_dir(dir.path().join(CURRENT)).unwrap();
    assert!(Install::of(&dir.path().join(OLD)).is_err(), "a folder is no link");
}

#[test]
fn a_program_that_does_not_run_here_or_has_no_version_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    for script in ["echo not for this computer >&2; exit 1", "echo ../up", "true"] {
        write_coc(dir.path(), script);
        let error = version_of(dir.path()).unwrap_err();
        assert!(error.contains("does not start here"), "{script}: {error}");
    }
    assert!(version_of(&dir.path().join("empty")).is_err());
}

#[test]
fn needs_a_whole_hash_before_anything_else() {
    for hash in ["", "abc", &"g".repeat(64)] {
        let error = update("no-such-file", hash, Console::COLORED).unwrap_err();
        assert!(error.contains("--sha256 needs"), "{hash}: {error}");
    }
}
