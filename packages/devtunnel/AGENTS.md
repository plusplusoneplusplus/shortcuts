# devtunnel

Follow [root guidance](../../AGENTS.md). Private workspace package with Electron-free Microsoft Dev Tunnels host management. It must never import Electron or CoC packages. `coc-desktop` owns the Electron wiring (`devtunnel-glue.ts`) and the Configure dialog (`devtunnel-modal.ts`).

- `cli.ts`: resolves the `devtunnel` binary (PATH, then `~/.coc/bin`), creates or reuses the tunnel (never anonymous access), and keeps exactly one HTTP port binding on the active port. The default runner kills any call that outlives `COC_DEVTUNNEL_CLI_TIMEOUT_SEC` (default 30).
- `host.ts`: `DevTunnelHostManager` runs one `devtunnel host` child, selects the public URL for the port, probes liveness, re-hosts periodically, and serializes Start/Stop/Retry. While enabled, every failure (including a failed manual Start/Retry) reconnects with jittered backoff; `nudge()` (wake/unlock) checks or retries right away. The binding step and liveness probe are time-boxed, and every transition is logged. `COC_DEVTUNNEL_*` env vars tune timeouts.
- `config.ts`: the versioned `desktop-devtunnel.json` preference (`tunnelId`, `enabled`, `version`, optional `publicUrl`) under a caller-supplied data dir, written atomically. Missing means off. `publicUrl` caches the persistent tunnel's web URL: Dev Tunnels assigns the `<code>` in `https://<code>-<port>.<cluster>.devtunnels.ms` itself (the tunnel ID never appears in it), and the URL stays the same for the life of the tunnel, so Copy Public URL offers the cached one in every state.
- `launch.ts`: the launch gate (`shouldAutoStartTunnel`) and non-blocking auto-start.
- Every process, filesystem, clock, and env dependency is injectable, so tests run under plain Node. Keep it that way.
- Ships CommonJS from `dist/`, since Electron's main process loads it. `coc-desktop`'s `prebuild` builds it; `coc-desktop`'s vitest aliases it to `src/`.
- `npm run build -w packages/devtunnel`; `npm run test:run -w packages/devtunnel`.
