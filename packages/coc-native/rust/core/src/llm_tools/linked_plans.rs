//! `propose_linked_pull_requests`: the project chat splits one large task into
//! pull requests that build on each other. It only posts a decision card; the
//! plan is stored, and carried out by `linked_prs`, once the user taps Start.
//!
//! Host: `linkedPlans.repo(projectId, url)` → `{ repoUrl, mainBranch }`, or why
//! the project can't have such a plan, and the operations of [`super::decisions`].

use super::{decisions, error_result, items, random_id, trimmed, Host, ToolError, ToolResult};
use crate::linked_prs::plans::{check_parts, Plan, PlanPart};
use crate::ralph::json::Js;
use crate::sandbox_repo_url::parse;

const NOTE: &str =
    "The card is in front of the user and nothing has started. When they pick Start, \
    CoC starts a thread for each part when its turn comes, keeps the later parts up to date and \
    merges them in order: don't start threads for the parts yourself, and don't repeat the plan \
    in your reply.";

pub(super) async fn propose(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    post(args, ctx, host).await.unwrap_or_else(ToolError::into_result)
}

async fn post(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let field = |of: &Js, key: &str| trimmed(&of.prop(key)).to_owned();
    let title = field(args, "title");
    if title.is_empty() {
        return Ok(error_result("title is required"));
    }
    let parts: Vec<PlanPart> = (items(&args.prop("parts")).iter().zip(1..))
        .map(|(part, number)| PlanPart {
            id: number.to_string(),
            title: field(part, "title"),
            brief: field(part, "brief"),
            builds_on: Some(part.prop("builds_on"))
                .filter(|below| !below.is_nullish())
                .map(|below| below.js_string()),
            ..PlanPart::default()
        })
        .collect();
    if parts.len() < 2 {
        return Ok(error_result("Give two parts or more; one part is an ordinary thread"));
    }
    if let Some(part) = parts.iter().find(|part| part.brief.is_empty()) {
        return Ok(error_result(format!("Part {} has no brief", part.id)));
    }
    if let Err(error) = check_parts(&parts) {
        return Ok(error_result(error));
    }

    let project = ctx.prop("projectId");
    let repo = host.call("linkedPlans.repo", vec![project.clone(), args.prop("repo")]).await?;
    let (repo_url, main_branch) =
        (repo.prop("repoUrl").js_string(), repo.prop("mainBranch").js_string());
    let name = parse(&repo_url).map_err(ToolError::new)?.name;
    let question = format!("Build \"{title}\" in {name} as {} linked pull requests?", parts.len());
    let start = format!(
        "{}\nEach part gets its own thread. CoC merges it into {main_branch} as soon as its turn \
         comes and its checks pass.",
        parts.iter().map(line).collect::<Vec<_>>().join("\n")
    );
    let options = [("Start", start.as_str()), ("Don't start", "Nothing is changed.")];
    let options = options.map(|(label, consequence)| {
        Js::obj(vec![("label", Js::str(label)), ("consequence", Js::str(consequence))])
    });
    let plan = Plan {
        id: random_id("plan_", 16),
        title,
        repo_url,
        main_branch,
        parts,
        chat: Some(ctx.prop("processId").js_string()),
        told: None,
        times_told: 0,
    };
    let plan = serde_json::to_value(&plan).map_err(|error| ToolError::new(error.to_string()))?;
    let linked = vec![("projectId", project), ("plan", Js::from_value(&plan))];
    let shown = vec![
        ("question", Js::Str(question)),
        ("options", Js::Arr(options.into())),
        ("recommended", Js::Num(0.0)),
    ];
    let mut card = Js::obj(shown.clone());
    card.set("linkedPlan", Js::obj(linked));
    let mut result = vec![("decision_id", decisions::post(card, ctx, host).await?)];
    result.extend(shown);
    result.push(("note", Js::str(NOTE)));
    Ok(Js::obj(result))
}

fn line(part: &PlanPart) -> String {
    let on = part.builds_on.as_ref().map(|below| format!(" (builds on {below})"));
    format!("{}. {}{}", part.id, part.title, on.unwrap_or_default())
}
