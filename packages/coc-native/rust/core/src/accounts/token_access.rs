//! What a GitHub token can do, worded for the person who added it. A read-only
//! token is a valid choice, so problems are warnings.

use super::{items, text};
use crate::ralph::json::Js;

const WANTED_SCOPES: [&str; 2] = ["repo", "workflow"];

/// The kind a token's prefix (never the token) says it is.
fn kind(prefix: &str) -> &'static str {
    match prefix {
        _ if prefix.starts_with("github_pat_") => "fine-grained",
        _ if prefix.starts_with("ghp_") => "classic",
        _ if prefix.starts_with("gho_") => "oauth",
        _ if prefix.starts_with("ghu_") || prefix.starts_with("ghs_") => "app",
        _ => "unknown",
    }
}

/// From the token's prefix, the scopes GitHub reports and whether each repo
/// takes a push.
pub(super) fn describe(op: &Js) -> Js {
    let (scopes, repos) = (op.prop("scopes"), op.prop("repos"));
    let kind = kind(text(&op.prop("prefix")));
    // GitHub checks a fine-grained token per repository, not by scopes.
    let per_repository = kind == "fine-grained";
    let mut warnings = Vec::new();
    if !per_repository && kind != "app" {
        let noun = if kind == "classic" { "classic token" } else { "token" };
        for wanted in WANTED_SCOPES {
            if !items(&scopes).iter().any(|scope| text(scope) == wanted) {
                warnings.push(format!("This {noun} has no `{wanted}` scope."));
            }
        }
    }
    for entry in items(&repos) {
        let repo = entry.prop("repo");
        let repo = text(&repo);
        match text(&entry.prop("push")) {
            "read-only" => warnings.push(format!("This token cannot push to {repo}.")),
            "unknown" => {
                warnings.push(format!("GitHub did not say whether this token can push to {repo}."));
            }
            _ => {}
        }
    }
    Js::obj(vec![
        ("tokenKind", Js::str(kind)),
        ("scopes", if per_repository { Js::Arr(vec![]) } else { scopes }),
        ("perRepository", per_repository.into()),
        ("warnings", Js::Arr(warnings.into_iter().map(Js::Str).collect())),
        ("repos", repos),
    ])
}
