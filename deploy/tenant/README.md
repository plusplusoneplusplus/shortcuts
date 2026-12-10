# One CoC per tenant (reference deployment)

Reference manifests for running `ghcr.io/plusplusoneplusplus/coc` as a managed service, one instance per tenant. The control plane (registry, provisioning, IdP, billing) is out of scope; these files are the image's contract with it.

| File | Contents |
|---|---|
| `tenant.yaml` | Kubernetes Namespace, PVCs (`/data`, `/work`), Secret, ConfigMap, Deployment (`coc` + `auth-proxy` sidecar), Service, Ingress, NetworkPolicy |
| `docker-compose.tenant.yml` | Docker equivalent: `coc` joins the `auth-proxy` network namespace; only `8080` is published, on host loopback |

## Pattern

```
ingress t-<id>.coc.example.com --TLS--> auth-proxy (pod IP:8080, OIDC, user in tenant)
                                            --> coc on 127.0.0.1:4000 (same netns)
                                                /data per-tenant PVC, /work tenant repos
```

- **Loopback plus same-namespace sidecar.** CoC always binds `127.0.0.1`, so only a process in its network namespace (the auth sidecar) can reach it. Nothing points at port 4000.
- **One hostname per tenant.** The SPA assumes the root path. The sidecar must not set `X-Forwarded-Prefix`, must pass WebSockets and SSE, and needs long or disabled idle timeouts.
- **A tenant is one trust domain.** CoC has no user model; anyone past the sidecar sees every chat, repo, terminal, and credential. Separate users need separate tenants.
- **Agent auth:** put `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` in the tenant Secret, or log in once from the in-app terminal (state persists under `/data`).

## Image contract

- uid/gid `1000`; `fsGroup: 1000` on PVCs. `HOME=/data`, data dir `/data/.coc`, repos under `/work`.
- Keep `--host 127.0.0.1` in `args`. Health is `GET http://127.0.0.1:4000/api/health`; Kubernetes probes use `exec` because `httpGet` hits the pod IP.
- SIGTERM drains the queue before exit. Set the grace period at or above `--drain-timeout`.
- Single replica, `strategy: Recreate`, RWO storage (SQLite).
- Optional idempotent first-boot seeding: `COC_INIT_CONFIG`, `COC_INIT_REPOS`, `COC_INIT_SKILLS_DIR`, `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL` (see `docker/entrypoint.sh`). Failed clones never block startup.
- The `coc` CLI is on `PATH` for `kubectl exec ... -c coc -- coc queue ...`.

## Lifecycle

- **Provision:** Namespace, PVCs, Secret, ConfigMap, Deployment; route Service/Ingress only once healthy.
- **Upgrade:** bump `IMAGE_TAG` (pin versions, canary first); `Recreate` drains and starts on the same PVC.
- **Delete:** scale to 0, snapshot `/data`, destroy the namespace.
- **Idle:** scaling to 0 is safe; schedules simply do not fire.

## Isolation checklist

Autopilot agents run arbitrary commands with tenant credentials. Treat each container as hostile.

- [ ] Non-root, no privilege escalation, all capabilities dropped, seccomp `RuntimeDefault`; consider gVisor or Kata.
- [ ] Ingress only from the ingress controller to `8080`.
- [ ] Egress allowlist (IdP, GitHub, OpenAI, Anthropic, npm, DNS); block RFC1918 and cloud metadata.
- [ ] No cluster credentials (`automountServiceAccountToken: false`) and no cross-tenant volumes.
- [ ] Resource requests and limits.
- [ ] Per-tenant, rotated secrets.
- [ ] Per-tenant log shipping (`/data/.coc/logs/*.ndjson`) and volume snapshots.
