/**
 * CoC Desktop — starting the server through `coc-server`, the Rust front.
 *
 * The front (packages/coc-native/rust/server) owns the server's port and
 * proxies every request to the Node server it starts on a private loopback
 * port. Here the desktop main process starts the front with this app's own
 * server entry and Node (Electron as Node), so the server it runs is exactly
 * the one the direct fork runs; only the process tree differs:
 *
 *   Electron main ─ coc-server ─ Electron-as-Node `server-entry.js`
 *
 * There is no IPC channel through the front, so the main process talks to the
 * server over stdin (`coc-server --forward-stdin`): JSON lines, the same
 * `shutdown` message the fork gets over IPC. When the main process or the
 * front dies, the server's stdin ends and it shuts down, as on an IPC
 * `disconnect`. Readiness is the front answering `GET /api/health` on the port.
 *
 * Electron-free, like server-controller.ts.
 */

/** `0` starts the server directly even when coc-server is bundled. */
export const RUST_FRONT_ENV = 'COC_DESKTOP_RUST_FRONT';

/**
 * The coc-server binary to start the server through, or undefined to fork it
 * directly: when {@link RUST_FRONT_ENV} is `0`, or no binary is bundled.
 */
export function rustFrontBinary(env: NodeJS.ProcessEnv, find: () => string | undefined): string | undefined {
    if (env[RUST_FRONT_ENV] === '0') { return undefined; }
    return find();
}

/** coc-server's arguments to serve `entry`, run by `node`, on host:port. */
export function frontArgs(options: { host: string; port: number; node: string; entry: string; readyTimeoutMs: number }): string[] {
    return [
        '--port', String(options.port),
        '--host', options.host,
        '--node', options.node,
        '--entry', options.entry,
        '--ready-timeout', String(Math.max(1, Math.ceil(options.readyTimeoutMs / 1000))),
        '--forward-stdin',
    ];
}

/** How long the server behind the front may take to close once its stdin ends. */
export const PARENT_GONE_EXIT_MS = 3_000;

/** The control line that asks the server to shut down (stdin of the front). */
export function shutdownLine(drain: boolean): string {
    return `${JSON.stringify({ type: 'shutdown', drain })}\n`;
}

/**
 * Where server-entry listens: `-p <port>` / `-H <host>` from the `serve`
 * arguments the front passes, else the desktop's environment (direct fork).
 */
export function listenAddress(argv: readonly string[], env: NodeJS.ProcessEnv): { host: string; port: number } {
    const flag = (name: string) => {
        const i = argv.indexOf(name);
        return i === -1 ? undefined : argv[i + 1];
    };
    return {
        host: flag('-H') || env.COC_DESKTOP_HOST || '127.0.0.1',
        port: Number(flag('-p') ?? env.COC_DESKTOP_PORT) || 0,
    };
}

/**
 * server-entry's control channel behind the front: calls `onMessage` for each
 * JSON line on `input` (other lines are ignored), and `onEnd` once it ends.
 */
export function readControlLines(
    input: NodeJS.ReadableStream,
    onMessage: (message: unknown) => void,
    onEnd: () => void,
): void {
    let buffered = '';
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
        buffered += chunk;
        let newline: number;
        while ((newline = buffered.indexOf('\n')) !== -1) {
            const line = buffered.slice(0, newline).trim();
            buffered = buffered.slice(newline + 1);
            if (!line) { continue; }
            try {
                onMessage(JSON.parse(line));
            } catch {
                /* not a control message */
            }
        }
    });
    let ended = false;
    const end = () => {
        if (ended) { return; }
        ended = true;
        onEnd();
    };
    input.on('end', end);
    input.on('error', end);
}

/**
 * For a server started without coc-server: every `COC_STORE_OWNER_*` and
 * `COC_SERVICE_OWNER_*` that `env` sets to `server`, set to `node`. With no
 * coc-server to own them, those stores would refuse every call; both servers
 * keep their data in the same files, so Node reads what coc-server wrote.
 */
export function nodeOwnersFor(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const owners: NodeJS.ProcessEnv = {};
    for (const name of Object.keys(env)) {
        if (/^COC_(STORE|SERVICE)_OWNER_/.test(name) && env[name]?.trim() === 'server') {owners[name] = 'node';}
    }
    return owners;
}

