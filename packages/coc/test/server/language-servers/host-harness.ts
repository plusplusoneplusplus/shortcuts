/**
 * Drives the native language-server host without a WebSocket: a scratch data
 * directory and repo, clients that speak the browser protocol, and
 * {@link HostSession}, which lets a suite about one real language server use
 * plain `file:` URIs.
 */

import {
    builtInLanguageServerDefinitions,
    LanguageServerHost,
    writeLanguageServerConfig,
    type LanguageServerClient,
    type LanguageServerDefinition,
    type LanguageServerHostOptions,
    type LanguageServerSessionState,
} from '@plusplusoneplusplus/coc-native';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { safeRm } from '../../helpers/safe-rm';

export const FIXTURE_SERVER = path.join(__dirname, 'fixtures', 'echo-language-server.mjs');

export function echoDefinition(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
    return {
        id: 'echo',
        displayName: 'Echo Test Server',
        languageIds: ['plaintext'],
        filePatterns: ['**/*.txt'],
        command: process.execPath,
        args: [FIXTURE_SERVER],
        rootMarkers: ['package.json'],
        ...overrides,
    };
}

/** `coc-file://<workspace>/<path>`, the document identity a browser uses. */
export function browserDocumentUri(workspaceId: string, relativePath: string): string {
    return `coc-file://${encodeURIComponent(workspaceId)}/${relativePath.split('/').map(encodeURIComponent).join('/')}`;
}

/** The capability inside `coc-lsp-external://<resourceId>/<displayName>`. */
export function parseExternalResourceUri(uri: string): { resourceId: string; displayName: string } | undefined {
    const match = /^coc-lsp-external:\/\/([^/?#]+)\/([^/?#]*)/.exec(uri);
    return match ? { resourceId: decodeURIComponent(match[1]), displayName: decodeURIComponent(match[2]) } : undefined;
}

export async function waitFor(check: () => boolean | Promise<boolean>, what = 'condition', timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

/** A message of the browser protocol; suites read the fields they expect. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Message = { type: string } & Record<string, any>;

export class HostClient {
    readonly received: Message[] = [];
    private readonly socket: LanguageServerClient;
    private nextId = 1;

    constructor(host: LanguageServerHost, workspaceId: string, workspaceRoot: string, editingSessionId: string) {
        const id = `client-${Math.random().toString(36).slice(2)}`;
        this.socket = host.connect(
            { id, workspaceId, workspaceRoot, editingSessionId },
            (text) => { this.received.push(JSON.parse(text) as Message); },
        );
    }

    send(message: Message): void {
        this.socket.receive(JSON.stringify(message));
    }

    close(): void {
        this.socket.close();
    }

    async next(match: (message: Message) => boolean, what: string, timeoutMs = 15_000): Promise<Message> {
        let found: Message | undefined;
        await waitFor(() => (found = this.received.find(match)) !== undefined, what, timeoutMs);
        return found!;
    }

    /** Every attachment for a document (or the workspace), or the refusal. */
    async tryAttach(relativePath?: string): Promise<Message[]> {
        const requestId = `attach-${this.nextId++}`;
        this.send(relativePath === undefined
            ? { type: 'lsp-attach-workspace', requestId }
            : { type: 'lsp-attach', requestId, path: relativePath });
        await this.next((m) => m.requestId === requestId && (m.type === 'lsp-unavailable' || m.complete === true), 'the attach answer');
        return this.received.filter((m) => m.requestId === requestId);
    }

    /** The preferred attachment; throws when the host refused. */
    async attach(relativePath?: string): Promise<Message> {
        const [first] = await this.tryAttach(relativePath);
        if (first.type !== 'lsp-attached') throw new Error(`${first.reason}: ${first.detail}`);
        return first;
    }

    detach(attachment: Message): void {
        this.send({ type: 'lsp-detach', attachmentId: attachment.attachmentId });
    }

    /** The whole answer, error included. */
    async exchange(attachment: Message, method: string, params?: unknown, timeoutMs?: number): Promise<Message> {
        const id = `request-${this.nextId++}`;
        this.send({ type: 'lsp-request', attachmentId: attachment.attachmentId, id, method, params });
        return this.next((m) => m.type === 'lsp-response' && m.id === id, `the ${method} answer`, timeoutMs);
    }

    async request<T>(attachment: Message, method: string, params?: unknown, timeoutMs?: number): Promise<T> {
        const { error, result } = await this.exchange(attachment, method, params, timeoutMs);
        if (error) throw Object.assign(new Error(error.message), { code: error.code });
        return result as T;
    }

    notify(attachment: Message, method: string, params?: unknown): void {
        this.send({ type: 'lsp-notify', attachmentId: attachment.attachmentId, method, params });
    }

    /** States of an attachment's session, oldest first. */
    states(attachment: Message): LanguageServerSessionState[] {
        return this.received
            .filter((m) => m.sessionKey === attachment.sessionKey && m.state)
            .map((m) => m.state as LanguageServerSessionState);
    }

    state(attachment: Message): LanguageServerSessionState {
        return this.states(attachment).at(-1)!;
    }

    async status(attachment: Message, ...statuses: string[]): Promise<LanguageServerSessionState> {
        await waitFor(() => statuses.includes(this.state(attachment).status), `status ${statuses.join(' or ')}`, 15_000);
        return this.state(attachment);
    }
}

export class HostHarness {
    private readonly dirs: string[] = [];
    readonly dataDir = this.tempDir('coc-lsp-host-data-');
    readonly host: LanguageServerHost;

    constructor(options: Partial<LanguageServerHostOptions> = {}) {
        this.host = new LanguageServerHost({ startTimeoutMs: 10_000, requestTimeoutMs: 5_000, ...options, dataDir: this.dataDir });
    }

    /** A scratch folder, under its real name: servers report that spelling. */
    tempDir(prefix = 'coc-lsp-host-'): string {
        const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
        this.dirs.push(dir);
        return dir;
    }

    configure(workspaceId: string, definitions: LanguageServerDefinition[], more: { searchPaths?: string[]; disabled?: string[] } = {}): void {
        const written = writeLanguageServerConfig(this.dataDir, workspaceId, { definitions, ...more });
        if (!written.ok) throw new Error(JSON.stringify(written.errors));
    }

    connect(workspaceId: string, workspaceRoot: string, editingSessionId = 'browser-1'): HostClient {
        return new HostClient(this.host, workspaceId, workspaceRoot, editingSessionId);
    }

    async dispose(): Promise<void> {
        await this.host.dispose();
        for (const dir of this.dirs.splice(0)) await safeRm(dir);
    }
}

function mapStrings(value: unknown, map: (text: string) => string): unknown {
    if (typeof value === 'string') return map(value);
    if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [map(key), mapStrings(item, map)]));
    }
    return value;
}

/** One definition serving one project, spoken to with `file:` URIs. */
export class HostSession {
    private readonly harness: HostHarness;
    private readonly client: HostClient;
    private readonly fileRoot: string;
    private readonly listeners: { method: string; handler: (params: unknown) => void }[] = [];
    private attachment?: Message;

    constructor(private readonly options: {
        definition: LanguageServerDefinition;
        rootPath: string;
        /** The document that starts the server; the workspace itself when omitted. */
        document?: string;
        startTimeoutMs?: number;
        requestTimeoutMs?: number;
    }) {
        const { definition, rootPath, startTimeoutMs, requestTimeoutMs } = options;
        this.harness = new HostHarness({ startTimeoutMs, requestTimeoutMs });
        this.harness.configure('ws', [definition], {
            disabled: builtInLanguageServerDefinitions().map(({ id }) => id).filter((id) => id !== definition.id),
        });
        this.fileRoot = `${pathToFileURL(rootPath).href}/`;
        this.client = this.harness.connect('ws', rootPath);
        const push = this.client.received.push.bind(this.client.received);
        this.client.received.push = (...messages: Message[]): number => {
            for (const message of messages) {
                if (message.type !== 'lsp-notification') continue;
                for (const { method, handler } of this.listeners) {
                    if (method === message.method) handler(this.toHost(message.params));
                }
            }
            return push(...messages);
        };
    }

    async start(): Promise<void> {
        this.attachment = await this.client.attach(this.options.document);
        const timeoutMs = (this.options.startTimeoutMs ?? 10_000) + 5_000;
        await waitFor(() => !['disabled', 'starting'].includes(this.getState().status), 'the server to start', timeoutMs);
        const { status, detail } = this.getState();
        if (status !== 'ready' && status !== 'indexing') throw new Error(`${status}: ${detail}`);
    }

    getState(): LanguageServerSessionState {
        return this.client.state(this.attachment!);
    }

    onNotification(method: string, handler: (params: unknown) => void): void {
        this.listeners.push({ method, handler });
    }

    sendNotification(method: string, params?: unknown): void {
        this.client.notify(this.attachment!, method, this.toBrowser(params));
    }

    async sendRequest<T = unknown>(method: string, params?: unknown): Promise<T> {
        const timeoutMs = (this.options.requestTimeoutMs ?? 120_000) + 5_000;
        return this.toHost(await this.client.request(this.attachment!, method, this.toBrowser(params), timeoutMs)) as T;
    }

    dispose(): Promise<void> {
        return this.harness.dispose();
    }

    private toBrowser(value: unknown): unknown {
        return mapStrings(value, (text) => (text.startsWith(this.fileRoot) ? `coc-file://ws/${text.slice(this.fileRoot.length)}` : text));
    }

    private toHost(value: unknown): unknown {
        return mapStrings(value, (text) => (text.startsWith('coc-file://ws/') ? this.fileRoot + text.slice('coc-file://ws/'.length) : text));
    }
}
