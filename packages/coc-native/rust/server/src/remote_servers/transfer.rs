//! `ServerService.TransferCommits`: commits exported from a repo on one CoC
//! (this one or a remote) with `GitService.Diff{format_patch}` and applied
//! to a repo on another with `GitService.Run{apply_patch}`. The browser can't
//! always reach a remote itself (SSH forwards, tunnels), so this server makes
//! both calls. Node's version is coc's `server/servers/commit-transfer.ts`,
//! whose answers and error texts these are.
//!
//! "This server" is this front's own public port, so each Git call goes to
//! whichever process answers `GitService` here.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use coc_api::v1::{
    diff_request, run_request, ApplyPatchOp, DiffRequest, DiffResponse, PatchSource, RunRequest,
    RunResponse, Shas, TransferCommitsRequest, TransferCommitsResponse,
};
use coc_api::{Message, Name};
use serde_json::Value;

use super::{filled, text, RemoteServers};
use crate::json;
use crate::services::{Answer, Code, ConnectError};

const LOCAL_LABEL: &str = "Current CoC";
const TIMEOUT: Duration = Duration::from_secs(30);

/// Where a Git call goes.
struct Endpoint {
    id: String,
    label: String,
    url: String,
}

fn refused(code: Code, message: impl Into<String>) -> Answer {
    ConnectError::new(code, message).into()
}

/// A hash git takes: 4 to 40 hex digits.
fn is_sha(sha: &str) -> bool {
    (4..=40).contains(&sha.len()) && sha.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// A Connect error code by its name in an error body.
fn code_named(name: &str) -> Code {
    match name {
        "invalid_argument" => Code::InvalidArgument,
        "unauthenticated" => Code::Unauthenticated,
        "permission_denied" => Code::PermissionDenied,
        "not_found" => Code::NotFound,
        "already_exists" => Code::AlreadyExists,
        "failed_precondition" => Code::FailedPrecondition,
        "aborted" => Code::Aborted,
        "resource_exhausted" => Code::ResourceExhausted,
        "deadline_exceeded" => Code::DeadlineExceeded,
        "unimplemented" => Code::Unimplemented,
        "unavailable" => Code::Unavailable,
        "internal" => Code::Internal,
        _ => Code::Unknown,
    }
}

/// The code connect-node gives an error answer without a Connect body.
fn code_of_status(status: u16) -> Code {
    match status {
        400 => Code::Internal,
        401 => Code::Unauthenticated,
        403 => Code::PermissionDenied,
        404 => Code::Unimplemented,
        429 | 502..=504 => Code::Unavailable,
        _ => Code::Unknown,
    }
}

/// The URL this front answers at, for a call to itself.
pub(super) fn local_url(public: SocketAddr) -> String {
    let ip = match public.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        ip => ip,
    };
    format!("http://{}", SocketAddr::new(ip, public.port()))
}

impl RemoteServers {
    pub(super) async fn transfer_rpc(
        &self,
        req: TransferCommitsRequest,
    ) -> Result<TransferCommitsResponse, Answer> {
        if req.source_repo_id.is_empty() {
            return Err(refused(Code::InvalidArgument, "source_repo_id is required"));
        }
        if req.target_repo_id.is_empty() {
            return Err(refused(Code::InvalidArgument, "target_repo_id is required"));
        }
        let shas: Vec<String> = req
            .shas
            .iter()
            .map(|sha| sha.trim().to_owned())
            .filter(|sha| !sha.is_empty())
            .collect();
        if shas.is_empty() {
            return Err(refused(Code::InvalidArgument, "at least one sha is required"));
        }
        if !shas.iter().all(|sha| is_sha(sha)) {
            return Err(refused(Code::InvalidArgument, "shas must all be git commit hashes"));
        }
        let source = self.endpoint(&req.source_server_id).await?;
        let target = self.endpoint(&req.target_server_id).await?;

        let export = DiffRequest {
            repo_id: req.source_repo_id.clone(),
            source: Some(diff_request::Source::FormatPatch(Shas { shas })),
            ..Default::default()
        };
        let exported: DiffResponse = self.git(&source, "export", "Diff", &export).await?;
        let patch_source = PatchSource {
            server_id: source.id.clone(),
            server_label: source.label.clone(),
            ..exported.patch_source.unwrap_or_default()
        };
        let apply = RunRequest {
            repo_id: req.target_repo_id.clone(),
            op: Some(run_request::Op::ApplyPatch(ApplyPatchOp {
                patch: exported.diff,
                stash: req.stash,
                source: Some(patch_source.clone()),
            })),
            ..Default::default()
        };
        let result: RunResponse = self.git(&target, "apply", "Run", &apply).await?;
        Ok(TransferCommitsResponse {
            result: Some(result),
            source: Some(patch_source),
            target_server_label: target.label,
        })
    }

    /// This server for an empty id, else a registered remote that answers now.
    async fn endpoint(&self, id: &str) -> Result<Endpoint, Answer> {
        if id.is_empty() {
            let Some(url) = self.inner.local.get().cloned() else {
                let message = "Current CoC server is not available for a local transfer";
                return Err(refused(Code::Unavailable, message));
            };
            return Ok(Endpoint { id: String::new(), label: LOCAL_LABEL.into(), url });
        }
        let Some(server) = self.get(id) else {
            return Err(refused(Code::NotFound, format!("Remote server not found: {id}")));
        };
        let label = text(&server, "label");
        let health = self.probe(&server, true).await;
        let online = text(&health, "status") == "online";
        match filled(&health, "effectiveUrl").filter(|_| online) {
            Some(url) => Ok(Endpoint { id: id.to_owned(), label, url }),
            None => {
                let why = filled(&health, "error").map(|error| format!(": {error}"));
                let message =
                    format!("Remote server \"{label}\" is not online{}", why.unwrap_or_default());
                Err(refused(Code::Unavailable, message))
            }
        }
    }

    /// One `GitService` call; a failure names the server and the phase and
    /// keeps the remote's code.
    async fn git<Req: Message + Name, Res: Message + Name + Default>(
        &self,
        endpoint: &Endpoint,
        phase: &str,
        method: &str,
        request: &Req,
    ) -> Result<Res, Answer> {
        let fail = |code: Code, message: String| {
            let place = if endpoint.id.is_empty() {
                endpoint.label.clone()
            } else {
                format!("{} ({})", endpoint.label, endpoint.id)
            };
            refused(code, format!("Cherry-pick {phase} failed on {place}: {message}"))
        };
        let sent = self
            .inner
            .http
            .post(format!("{}/rpc/coc.v1.GitService/{method}", endpoint.url))
            .header("Content-Type", "application/json")
            .body(json::encode(request))
            .timeout(TIMEOUT)
            .send()
            .await;
        let answer = match sent {
            Ok(answer) => answer,
            Err(error) if error.is_timeout() => {
                return Err(fail(Code::DeadlineExceeded, "the operation timed out".into()))
            }
            Err(error) => return Err(fail(Code::Unavailable, super::probe::describe(error))),
        };
        let status = answer.status().as_u16();
        let body = match answer.bytes().await {
            Ok(body) => body,
            Err(error) => return Err(fail(Code::Unavailable, super::probe::describe(error))),
        };
        if !(200..300).contains(&status) {
            let error: Value = serde_json::from_slice(&body).unwrap_or_default();
            return Err(match (error["code"].as_str(), error["message"].as_str()) {
                (Some(code), message) => fail(code_named(code), message.unwrap_or("").into()),
                _ => fail(code_of_status(status), format!("HTTP {status}")),
            });
        }
        json::decode(&body).ok_or_else(|| {
            fail(Code::Internal, format!("the answer is not a {}", Res::full_name()))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_only_hashes() {
        assert!(is_sha("abc1"));
        assert!(is_sha(&"a".repeat(40)));
        assert!(!is_sha("abc"));
        assert!(!is_sha(&"a".repeat(41)));
        assert!(!is_sha("not-a-hash!"));
    }

    #[test]
    fn calls_itself_on_a_loopback_address() {
        let any: SocketAddr = "0.0.0.0:4000".parse().unwrap();
        assert_eq!(local_url(any), "http://127.0.0.1:4000");
        let any6: SocketAddr = "[::]:4000".parse().unwrap();
        assert_eq!(local_url(any6), "http://[::1]:4000");
        let named: SocketAddr = "10.0.0.2:4000".parse().unwrap();
        assert_eq!(local_url(named), "http://10.0.0.2:4000");
    }
}
