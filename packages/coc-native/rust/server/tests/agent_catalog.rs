//! What coc-server keeps of the agents' command line tools (`agent_catalog.rs`):
//! how often a tool starts, and with which environment. A script plays the
//! tool, run with `node`; skipped when `node` is missing. That the answers equal
//! Node's is checked by coc's
//! `test/conformance/rust-front-agent-catalog.conformance.test.ts`.

use std::path::{Path, PathBuf};
use std::process::Command;

use coc_native_core::ralph::json::Js;
use coc_server::agent_catalog::{AgentCatalog, Asked, Launch, Models};

/// Plays `codex debug models`: one model, named by its environment. Notes each
/// start in its folder, and fails while the file `fail` is there.
const TOOL: &str = r#"
const fs = require('fs'), path = require('path');
fs.appendFileSync(path.join(__dirname, 'starts'), '.');
setTimeout(() => {
    if (fs.existsSync(path.join(__dirname, 'fail'))) process.exit(1);
    const name = `${process.env.TOOL_NAME} ${process.env.PATH}`;
    process.stdout.write(JSON.stringify({ models: [{ slug: 'm', display_name: name, visibility: 'list' }] }));
}, 200);
"#;

struct Tool(tempfile::TempDir);

impl Tool {
    fn new() -> Option<Self> {
        let found = Command::new("node").arg("--version").output();
        found.ok().filter(|found| found.status.success())?;
        let tool = Self(tempfile::tempdir().unwrap());
        std::fs::write(tool.at("tool.cjs"), TOOL).unwrap();
        Some(tool)
    }

    fn at(&self, name: &str) -> PathBuf {
        Path::new(self.0.path()).join(name)
    }

    fn starts(&self) -> usize {
        std::fs::read(self.at("starts")).map_or(0, |starts| starts.len())
    }

    fn launch(&self) -> Launch {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let node = std::env::split_paths(&path)
            .map(|folder| folder.join(if cfg!(windows) { "node.exe" } else { "node" }))
            .find(|file| file.is_file());
        Launch {
            command: node.unwrap().to_string_lossy().into_owned(),
            args: vec![self.at("tool.cjs").to_string_lossy().into_owned()],
            set: [("TOOL_NAME".to_owned(), "mine".to_owned())].into(),
            unset: vec!["PATH".to_owned()],
            ..Launch::default()
        }
    }
}

fn names(models: &Models) -> Vec<String> {
    models.iter().map(|model| model.prop("name").js_string()).collect()
}

#[tokio::test]
async fn a_tool_starts_once_for_everyone_and_again_when_its_list_is_forgotten() {
    let Some(tool) = Tool::new() else { return };
    let (catalog, launch) = (AgentCatalog::default(), tool.launch());
    let (one, two, three) = tokio::join!(
        catalog.models("codex", &launch),
        catalog.models("codex", &launch),
        catalog.fresh_models("codex", &launch),
    );
    assert_eq!(names(&one), ["mine undefined"], "the launch's environment");
    assert_eq!((names(&two), names(&three.unwrap())), (names(&one), names(&one)));
    assert_eq!(tool.starts(), 1);

    catalog.models("codex", &launch).await;
    assert_eq!(tool.starts(), 1, "a known list");
    catalog.fresh_models("codex", &launch).await.unwrap();
    assert_eq!(tool.starts(), 2);
    catalog.forget_models(Some("claude"));
    catalog.models("codex", &launch).await;
    assert_eq!(tool.starts(), 2, "another provider's");
    catalog.forget_models(None);
    catalog.models("codex", &launch).await;
    assert_eq!(tool.starts(), 3);
}

#[tokio::test]
async fn a_tool_that_fails_is_left_alone_for_a_while() {
    let Some(tool) = Tool::new() else { return };
    let (catalog, launch) = (AgentCatalog::default(), tool.launch());
    std::fs::write(tool.at("fail"), "").unwrap();
    assert!(catalog.models("codex", &launch).await.is_empty());
    assert!(catalog.models("codex", &launch).await.is_empty());
    assert_eq!(tool.starts(), 1);

    std::fs::remove_file(tool.at("fail")).unwrap();
    assert_eq!(catalog.fresh_models("codex", &launch).await.unwrap().len(), 1);
    std::fs::write(tool.at("fail"), "").unwrap();
    assert!(catalog.fresh_models("codex", &launch).await.is_err());
    assert_eq!(catalog.models("codex", &launch).await.len(), 1, "the last list there was");
}

#[tokio::test]
async fn claude_that_does_not_start_has_the_built_in_models() {
    let launch = Launch { command: "/no/such/claude".to_owned(), ..Launch::default() };
    let models = AgentCatalog::default().fresh_models("claude", &launch).await.unwrap();
    assert!(
        models.iter().all(|model| matches!(model.prop("id"), Js::Str(_))) && !models.is_empty()
    );
}

#[tokio::test]
async fn plan_usage_names_what_failed_and_leaves_out_what_is_off() {
    let missing = |id: &str, enabled| Asked {
        id: id.to_owned(),
        enabled,
        launch: Launch { error: Some(format!("no {id}")), ..Launch::default() },
    };
    let catalog = AgentCatalog::default();
    assert!(catalog.known_quota().is_none());
    let asked = vec![missing("copilot", true), missing("codex", false), missing("freehand", true)];
    let quota = catalog.fresh_quota(asked).await.unwrap();
    let read: Vec<_> =
        quota.providers.iter().map(|p| (p.id.as_str(), p.error.as_deref())).collect();
    assert_eq!(read, [("copilot", Some("no copilot")), ("freehand", None)]);
    assert_eq!(catalog.known_quota(), Some(quota));
}
