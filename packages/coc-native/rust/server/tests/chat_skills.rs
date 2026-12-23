//! With `COC_STORE_OWNER_CHAT_SKILLS=server` the front picks the skills a
//! chat's agent gets. That it picks what Node does is checked by coc's
//! `test/conformance/rust-front-chat-skills.conformance.test.ts`.

mod common;

use common::Front;
use serde_json::{json, Value};

#[tokio::test]
async fn picks_the_skills_of_a_chat() {
    let data = tempfile::tempdir().unwrap();
    let root = data.path().to_str().unwrap().to_owned();
    for path in ["skills/mine", "skills/both", "skills/off", "r/.github/skills/both"] {
        let dir = data.path().join(path);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("SKILL.md"), path).unwrap();
    }
    let context = move |body: &str| {
        let body: Value = serde_json::from_str(body).unwrap();
        let repo = json!({
            "id": "r", "rootPath": format!("{root}/r"), "disabledSkills": ["off"],
            "configured": [], "extraFolders": [], "enDevVisible": false, "members": [],
            "projectSkillsOff": ["off", "other"], "workspaces": [],
        });
        let mut context = json!({
            "dataDir": root, "cwd": root, "home": root, "bundledDir": format!("{root}/none"),
            "configFile": format!("{root}/config.yaml"), "pluginsEnabled": body["chatId"] != "off",
            "globalExtraFolders": [], "autoDetectDefaultFolders": false,
            "repo": if body["repoId"] == "r" { repo } else { Value::Null },
        });
        if body["repoId"] == "sandbox-broken" {
            context["sandboxPluginsError"] = json!("cannot download the plugin");
        }
        json!({ "result": context }).to_string()
    };
    let front = Front::with_chat_skills(context).await;
    let folder = data.path().join("r");
    let pick = async |repo: &str, chat: &str| {
        let place = json!({ "repoId": repo, "folder": folder, "chatId": chat });
        front.store("chat_skills/pick", place).await
    };

    let picked = pick("r", "").await;
    assert_eq!(picked["result"]["disabledSkills"], json!(["off", "other"]));
    let [together] = &picked["result"]["skillDirectories"].as_array().unwrap()[..] else {
        panic!("one folder: {picked}")
    };
    let together = std::path::Path::new(together.as_str().unwrap());
    let text = |name: &str| std::fs::read_to_string(together.join(name).join("SKILL.md")).ok();
    assert_eq!(text("mine").as_deref(), Some("skills/mine"));
    assert_eq!(text("both").as_deref(), Some("r/.github/skills/both"), "the repo's own wins");
    assert_eq!(text("off"), None);

    // Without plugins the provider reads the folders itself. No repo: nothing is off.
    let read = pick("none", "off").await;
    let folders = read["result"]["skillDirectories"].as_array().unwrap();
    assert_eq!(folders.len(), 2, "{read}");
    assert!(read["result"].get("disabledSkills").is_none(), "{read}");

    let refused = pick("sandbox-broken", "").await;
    assert_eq!(refused["error"]["message"], "cannot download the plugin");
}
