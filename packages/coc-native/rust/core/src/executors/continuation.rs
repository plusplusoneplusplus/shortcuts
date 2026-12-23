//! How a follow-up turn continues the conversation (was coc
//! `server/executors/continuation-mode.ts`): native resume of the bound
//! provider's session, or a continuation reconstructed from CoC's transcript.
//! A session id created by one provider is never offered to another.

use super::{get, truthy};
use serde_json::{Map, Value as Json};

/// `resolveContinuationMode(input)` as the decision object.
pub fn resolve(input: Option<&Json>) -> Json {
    let binding = get(input, "binding");
    let binding_provider = get(binding, "provider").filter(|v| !v.is_null());
    let provider = get(input, "requestedProvider").filter(|v| !v.is_null()).or(binding_provider);
    let provider_changed = provider != binding_provider;

    let mut out = Map::new();
    let reconstructed = |out: &mut Map<String, Json>, changed: bool| {
        out.insert("mode".into(), "reconstructed".into());
        if let Some(p) = provider {
            out.insert("provider".into(), p.clone());
        }
        out.insert("providerChanged".into(), changed.into());
        out.insert("strictResume".into(), false.into());
    };
    if provider_changed {
        reconstructed(&mut out, true);
        return Json::Object(out);
    }
    let strict = get(input, "strictResumeSessionId");
    let resume = strict.filter(|v| !v.is_null()).or_else(|| get(binding, "sessionId"));
    if !truthy(resume) {
        reconstructed(&mut out, false);
        return Json::Object(out);
    }
    out.insert("mode".into(), "native-resume".into());
    if let Some(p) = provider {
        out.insert("provider".into(), p.clone());
    }
    out.insert("resumeSessionId".into(), resume.cloned().unwrap_or(Json::Null));
    out.insert("providerChanged".into(), false.into());
    out.insert("strictResume".into(), strict.is_some().into());
    Json::Object(out)
}
