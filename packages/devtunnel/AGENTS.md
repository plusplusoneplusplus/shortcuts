# devtunnel

Follow [root guidance](../../AGENTS.md). Private workspace package with Electron-free Microsoft Dev Tunnels host management. It must never import Electron or CoC packages. `coc-desktop` owns the Electron wiring (`devtunnel-glue.ts`) and the Configure dialog (`devtunnel-modal.ts`).

- `cli.ts`: resolves the `devtunnel` binary (PATH, then `~/.coc/bin`), creates or reuses the tunnel (never anonymous access), and keeps exactly one HTTP port binding on the active port.
- `host.ts`: `DevTunnelHostManager` runs one `devtunnel host` child, selects the public URL for the port, probes liveness, reconnects with jittered backoff, re-hosts periodically, and serializes Start/Stop/Retry. `COC_DEVTUNNEL_*` env vars tune timeouts.
- `config.ts`: the versioned `desktop-devtunnel.json` preference (`tunnelId`, `enabled`, `version`, optional `cluster`) under a caller-supplied data dir, written atomically. Missing means off.
- `launch.ts`: the launch gate (`shouldAutoStartTunnel`) and non-blocking auto-start.
- Every process, filesystem, clock, and env dependency is injectable, so tests run under plain Node. Keep it that way.
- Ships CommonJS from `dist/`, since Electron's main process loads it. `coc-desktop`'s `prebuild` builds it; `coc-desktop`'s vitest aliases it to `src/`.
- `npm run build -w packages/devtunnel`; `npm run test:run -w packages/devtunnel`.
