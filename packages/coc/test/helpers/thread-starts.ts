/**
 * coc-server's part of starting a project's sandbox threads, by its own rules,
 * for tests of what this process does with the threads: each thread's host is
 * in this process too.
 */
import { DocumentCollection, runSandboxOpSync } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { CreateSandboxRequest, SandboxFirstChatRequest, SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import type { FrontThreadStarts } from '../../src/server/sandboxes/front-thread-starts';
import { SandboxError, type SandboxCopySource, type SandboxService } from '../../src/server/sandboxes/sandbox-service';

/** Where a thread's sandbox is made. */
export interface ThreadHost {
    label: string;
    create(body: CreateSandboxRequest, copy?: Array<SandboxCopySource | undefined>): Promise<SandboxInfo | undefined>;
    get(id: string): Promise<SandboxInfo | undefined>;
    /** Queues the first message of a thread on this server; resolves to its chat. */
    startChat?(link: any): Promise<string>;
}

export class ThreadStarts implements Pick<FrontThreadStarts, 'ask'> {
    private readonly links: DocumentCollection<any>;

    public constructor(store: ProcessStore, private readonly host: (serverId: string) => ThreadHost | undefined, private readonly changed?: (projectId: string, id: string) => void) {
        this.links = new DocumentCollection<any>(store.getDatabase(), 'remote-project-chats');
    }

    private rule<T>(op: string, args: object): T {
        return runSandboxOpSync<T>(`threads.${op}`, args, { nowMs: Date.now() });
    }

    private put(projectId: string, id: string, link: object): void {
        this.links.put(projectId, id, link);
        this.changed?.(projectId, id);
    }

    public async ask(projectId: string, id: string): Promise<{ status: number; message: string } | undefined> {
        const link = this.links.get(projectId, id);
        const host = this.host(link.serverId)!;
        let answer: object;
        try {
            answer = { answer: 'created', sandbox: await host.create(link.ask.body, link.ask.copy.map((source: SandboxCopySource | null) => source ?? undefined)) };
        } catch (error) {
            const { message } = error as Error;
            if (error instanceof SandboxError) {
                this.links.delete(projectId, id);
                return { status: error.status, message };
            }
            answer = { answer: 'silent', error: message };
        }
        this.put(projectId, id, this.rule('asked', { link: this.links.get(projectId, id), label: host.label, ...answer }));
        return undefined;
    }

    /** Move every thread that is starting on by one step. */
    public async advance(): Promise<void> {
        for (const projectId of this.links.listWorkspaceIds()) {
            for (const link of this.links.list(projectId)) {
                const host = this.host(link.serverId);
                if (link.state !== 'preparing' || !host) {continue;}
                const step = (read?: 'ok', sandbox?: SandboxInfo) => {
                    const next = this.rule<{ do: string; link?: object }>('advance', { link, host: { label: host.label, reachable: true }, read, sandbox });
                    if (next.link) {this.put(projectId, link.id, next.link);}
                    return next.do;
                };
                const first = step();
                if (first === 'ask') {await this.ask(projectId, link.id);}
                if (first !== 'fetch') {continue;}
                const sandbox = await host.get(link.sandboxId);
                if (step('ok', sandbox) !== 'send') {continue;}
                const update = { state: 'started', processId: await host.startChat!(link), sandboxStatus: 'ready', branch: sandbox!.branch, chatQueuedAt: new Date().toISOString() };
                this.put(projectId, link.id, this.rule('finish', { link, update }));
            }
        }
    }
}

/** Queues the first chats of the sandboxes `host` makes for other servers, once each is ready. */
export function firstChats(store: ProcessStore, host: () => SandboxService, startChat: (sandbox: SandboxInfo, request: SandboxFirstChatRequest) => Promise<string>): Pick<FrontThreadStarts, 'firstChat'> {
    const chats = new DocumentCollection<any>(store.getDatabase(), 'sandbox-first-chats');
    return {
        firstChat: async id => {
            void host().waitForPrepared(id).catch(() => undefined).then(async () => {
                const sandbox = await host().get(id);
                const failed = (error: string) => ({ sandboxId: id, state: 'failed', error });
                chats.put('_server', id, sandbox?.status !== 'ready' ? failed(sandbox?.error ?? 'The sandbox could not be prepared')
                    : await startChat(sandbox, chats.get('_server', id).request).then(
                        processId => ({ sandboxId: id, state: 'started', processId, queuedAt: new Date().toISOString() }),
                        (error: Error) => failed(error.message)));
            });
        },
    };
}
