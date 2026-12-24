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

/** `0` starts the server directly, without coc-server. */
export const RUST_FRONT_ENV = 'COC_DESKTOP_RUST_FRONT';

/** What to do when coc-server cannot start: the end of every such error. */
export const FRONT_STOP_HINT = 'Reinstall CoC, or set COC_DESKTOP_RUST_FRONT=0 and remove every COC_STORE_OWNER_* / COC_SERVICE_OWNER_* switch to run without it.';

/**
 * The coc-server binary to start the server through, or undefined to fork it
 * directly when {@link RUST_FRONT_ENV} is `0`. There is no fallback to a
 * direct fork: a missing binary throws, and so does a server-owned store or
 * service without coc-server.
 */
export function rustFrontBinary(env: NodeJS.ProcessEnv, find: () => string | undefined): string | undefined {
    if (env[RUST_FRONT_ENV] === '0') {
        const owned = Object.keys(env)
            .filter(name => /^COC_(STORE|SERVICE)_OWNER_/i.test(name) && env[name]?.trim().toLowerCase() === 'server')
            .sort();
        if (owned.length > 0) {
            throw new Error(`coc-server can't start: ${owned.join(', ')} need coc-server, but COC_DESKTOP_RUST_FRONT is 0. ${FRONT_STOP_HINT}`);
        }
        return undefined;
    }
    const binary = find();
    if (!binary) { throw new Error(`coc-server can't start: it is not in this app. ${FRONT_STOP_HINT}`); }
    return binary;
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

/** coc-server's own start limit does not count the time it moves a chat database. */
export const DATABASE_MOVE_LIMIT_MS = 15 * 60_000;

const MOVING_LINE = '[coc-server] moving the chat database: ';
const REASON_LINE = "[coc-server] CoC can't start: ";

/** The end of coc-server's reason when the old server can still open the chats (`chat_database/taking_over.rs`). */
const OLD_SERVER_HINT = ' To open CoC with the old server, start it with COC_STORE_OWNER_SQLITE=node.';

/** coc-server could not take over the chat database; the old server can still open it. */
export class ChatDatabaseError extends Error {
    override readonly name = 'ChatDatabaseError';
}

/** The error for the reason coc-server stopped with. */
export function frontStopError(reason: string): Error {
    return reason.endsWith(OLD_SERVER_HINT) ? new ChatDatabaseError(reason.slice(0, -OLD_SERVER_HINT.length)) : new Error(reason);
}

/**
 * What to add to `env` to have the chats on the old (Node) server. Every part
 * that `env` gives to coc-server goes back too, since it may need them there;
 * coc-server itself keeps the defaults that need them with Node.
 */
export function oldServerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const owners = Object.keys(env).filter(name => /^COC_(STORE|SERVICE|TURN)_OWNER_/i.test(name));
    return Object.fromEntries([...owners, 'COC_STORE_OWNER_SQLITE'].map(name => [name, 'node']));
}

/**
 * Read what coc-server says about its start: `onMoving` once when it moves the
 * chat database, which can take minutes. The function it answers gives the
 * reason it stopped for, once its output has ended; undefined when it gave none.
 */
export function readFrontStart(output: NodeJS.ReadableStream | null | undefined, onMoving?: () => void): () => Promise<string | undefined> {
    if (!output) { return () => Promise.resolve(undefined); }
    let buffered = '';
    let moving = false;
    let reason: string | undefined;
    output.on('data', (chunk: string | Buffer) => {
        const lines = (buffered + chunk.toString()).split(/\r?\n/);
        buffered = lines.pop() ?? '';
        for (const line of lines) {
            if (line.startsWith(REASON_LINE)) { reason = line.slice(REASON_LINE.length); }
            if (!moving && line.startsWith(MOVING_LINE)) {
                moving = true;
                onMoving?.();
            }
        }
    });
    const ended = new Promise<void>(resolve => output.once('end', resolve));
    return async () => {
        // A program it started may hold the output open.
        await Promise.race([ended, new Promise(resolve => setTimeout(resolve, 500).unref())]);
        return reason;
    };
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


