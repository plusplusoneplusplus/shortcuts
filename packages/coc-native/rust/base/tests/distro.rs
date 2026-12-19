//! The default-distro lookup: one spawn for concurrent callers, and only
//! definitive answers are cached. Ports `workspace-execution-distro.test.ts`
//! (which mocked `execFile`) to an injected lister.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use coc_base::workspace::{
    normalize_execution_path_async, resolve_context_async, translate_for_host_filesystem_async,
    DistroResolver, ExecutionContext, ListError,
};

const LIST: &str = "\n  NAME            STATE           VERSION\n* Ubuntu-24.04    Running         2\n  Debian          Stopped         2\n";
const ROOT: Option<&str> = Some("C:\\Windows");

async fn answer(calls: &AtomicUsize, result: Result<&str, ListError>) -> Result<String, ListError> {
    calls.fetch_add(1, Ordering::SeqCst);
    result.map(str::to_owned)
}

#[tokio::test]
async fn never_spawns_off_windows() {
    let resolver = DistroResolver::new();
    let calls = AtomicUsize::new(0);
    assert_eq!(resolver.resolve(false, ROOT, |_| answer(&calls, Ok(LIST))).await, None);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn reads_the_starred_distro_and_caches_it() {
    let resolver = DistroResolver::new();
    let calls = AtomicUsize::new(0);
    assert_eq!(resolver.get(true), None);
    for _ in 0..2 {
        let found = resolver.resolve(true, ROOT, |_| answer(&calls, Ok(LIST))).await;
        assert_eq!(found.as_deref(), Some("Ubuntu-24.04"));
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(resolver.get(true).as_deref(), Some("Ubuntu-24.04"));
    assert_eq!(resolver.get(false), None);
}

#[tokio::test]
async fn reads_nul_padded_utf16_output() {
    let resolver = DistroResolver::new();
    let padded: String = LIST.chars().flat_map(|c| [c, '\0']).collect();
    let found = resolver.resolve(true, ROOT, |_| async move { Ok(padded) }).await;
    assert_eq!(found.as_deref(), Some("Ubuntu-24.04"));
}

#[tokio::test]
async fn concurrent_callers_share_one_spawn() {
    let resolver = DistroResolver::new();
    let calls = AtomicUsize::new(0);
    let slow = |_| async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        answer(&calls, Ok(LIST)).await
    };
    let (a, b, c) = tokio::join!(
        resolver.resolve(true, ROOT, slow),
        resolver.resolve(true, ROOT, slow),
        resolver.resolve(true, ROOT, slow),
    );
    assert_eq!(
        [a, b, c],
        [
            Some("Ubuntu-24.04".to_owned()),
            Some("Ubuntu-24.04".to_owned()),
            Some("Ubuntu-24.04".to_owned())
        ]
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn retries_after_a_transient_failure() {
    let resolver = DistroResolver::new();
    let calls = AtomicUsize::new(0);
    assert_eq!(resolver.resolve(true, ROOT, |_| answer(&calls, Err(ListError::Other))).await, None);
    let found = resolver.resolve(true, ROOT, |_| answer(&calls, Ok(LIST))).await;
    assert_eq!(found.as_deref(), Some("Ubuntu-24.04"));
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn caches_a_missing_wsl_exe() {
    let resolver = DistroResolver::new();
    let calls = AtomicUsize::new(0);
    for _ in 0..2 {
        assert_eq!(
            resolver.resolve(true, ROOT, |_| answer(&calls, Err(ListError::NotFound))).await,
            None
        );
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn caches_no_distros_installed() {
    let resolver = DistroResolver::new();
    let calls = AtomicUsize::new(0);
    for _ in 0..2 {
        let none = resolver
            .resolve(true, ROOT, |_| answer(&calls, Ok("  NAME    STATE    VERSION\n")))
            .await;
        assert_eq!(none, None);
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_missing_system_root_is_a_definitive_absence() {
    let resolver = DistroResolver::new();
    let calls = AtomicUsize::new(0);
    assert_eq!(resolver.resolve(true, None, |_| answer(&calls, Ok(LIST))).await, None);
    assert_eq!(resolver.resolve(true, ROOT, |_| answer(&calls, Ok(LIST))).await, None);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn clearing_makes_the_next_call_look_again() {
    let resolver = DistroResolver::new();
    let calls = AtomicUsize::new(0);
    resolver.resolve(true, ROOT, |_| answer(&calls, Ok(LIST))).await;
    resolver.clear();
    assert_eq!(resolver.get(true), None);
    resolver.resolve(true, ROOT, |_| answer(&calls, Ok(LIST))).await;
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn the_lister_gets_the_wsl_executable() {
    let resolver = DistroResolver::new();
    let seen = std::sync::Mutex::new(String::new());
    resolver
        .resolve(true, ROOT, |exe| {
            *seen.lock().unwrap() = exe;
            async { Ok(LIST.to_owned()) }
        })
        .await;
    assert!(seen.lock().unwrap().ends_with("wsl.exe"));
}

// The async path helpers never spawn when the distro cannot matter.
#[tokio::test]
async fn async_path_helpers_skip_the_lookup_off_windows_and_for_unc_paths() {
    assert_eq!(normalize_execution_path_async(false, "/home/me/repo").await, "/home/me/repo");
    let unc = "\\\\wsl.localhost\\Debian\\home\\me\\repo";
    match resolve_context_async(true, Some(unc)).await {
        ExecutionContext::Wsl { distro, .. } => assert_eq!(distro.as_deref(), Some("Debian")),
        other => panic!("expected WSL, got {other:?}"),
    }
    assert_eq!(
        translate_for_host_filesystem_async(false, "/home/me/repo", None).await.unwrap(),
        "/home/me/repo"
    );
}
