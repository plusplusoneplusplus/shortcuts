use coc_native_core::sandbox_repo_url as core;
use napi_derive::napi;

#[napi(object)]
pub struct NativeSandboxParsedRepoUrl {
    pub url: String,
    pub host: String,
    pub segments: Vec<String>,
    pub name: String,
}

#[napi(object)]
pub struct NativeSandboxRepoUrlParse {
    pub ok: bool,
    pub value: Option<NativeSandboxParsedRepoUrl>,
    pub error: Option<String>,
}

#[napi]
pub fn sandbox_parse_repo_url(input: String) -> NativeSandboxRepoUrlParse {
    match core::parse(&input) {
        Ok(parsed) => NativeSandboxRepoUrlParse {
            ok: true,
            value: Some(NativeSandboxParsedRepoUrl {
                url: parsed.url,
                host: parsed.host,
                segments: parsed.segments,
                name: parsed.name,
            }),
            error: None,
        },
        Err(error) => NativeSandboxRepoUrlParse { ok: false, value: None, error: Some(error) },
    }
}
