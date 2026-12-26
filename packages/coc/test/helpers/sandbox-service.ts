/**
 * The sandbox host with coc-server's sandbox engine run in this process. The
 * looks that coc-server takes at the sandboxes (`rust/server/src/sandbox_checks.rs`)
 * run here too, on the same rules, when a test asks for them.
 */
import type { NativeHost } from '@plusplusoneplusplus/coc-native';
import { runSandboxOp, runSandboxOpSync } from '@plusplusoneplusplus/coc-native';
import type { SandboxInfo, SandboxPullRequestState } from '@plusplusoneplusplus/coc-shared/coc';
import type { SandboxManager } from '../../src/server/sandboxes/sandbox-manager';
import { SandboxError, SandboxService as Host, type SandboxServiceOptions } from '../../src/server/sandboxes/sandbox-service';
import { openManager } from '../server/sandboxes/manager/open-manager';

export interface TestSandboxServiceOptions extends SandboxServiceOptions {
    /** Reads a pull request's current state by URL, for {@link SandboxService.refreshPullRequestStates}. */
    pullRequestState?: (url: string) => Promise<SandboxPullRequestState>;
}

/** What the looks need of the host. */
interface Inside {
    manager: SandboxManager;
    rulesHost: NativeHost;
    chatFacts(workspaceId: string): Promise<object[]>;
    resolveChats(record: SandboxInfo): Promise<void>;
}

export class SandboxService extends Host {
    private readonly inside = this as unknown as Inside;

    constructor(private readonly given: TestSandboxServiceOptions) {
        super({
            ...given,
            openManager: options => ({
                manager: openManager(options),
                engineHost: {},
                checks: {
                    diskWarnings: async () => ({ enabled: false, hostName: '', minFreeBytes: 0, maxSandboxBytes: 0, lowFree: false, largest: [] }),
                    releaseFinished: () => this.releaseFinished(),
                },
            }),
        });
    }

    /** Close the sandboxes whose work is done; the ids closed. */
    async releaseFinished(): Promise<string[]> {
        const { manager, rulesHost } = this.inside;
        const nowMs = Date.parse(this.given.now?.() ?? new Date().toISOString());
        const released: string[] = [];
        for (const record of manager.list()) {
            if (record.status !== 'ready' || !(this.enabled || record.local === true)) {continue;}
            const chats = await this.inside.chatFacts(record.workspaceId);
            const finished = await runSandboxOp('host.finished', { record, chats }, rulesHost, { nowMs });
            if (!finished) {continue;}
            try {
                await manager.release(record.id, { park: 'always', automatic: true });
            } catch (error) {
                // Something is still open in it: next time.
                if (error instanceof SandboxError && error.status === 409) {continue;}
                throw error;
            }
            const closed = await this.refreshUnpushed(record.id);
            if (finished === 'done') {await this.inside.resolveChats(closed ?? manager.get(record.id)!);}
            released.push(record.id);
        }
        return released;
    }

    /** Release the sandboxes idle for `idleDays` days or whose chats are all resolved. */
    async sweepIdle(idleDays: number): Promise<string[]> {
        const { manager } = this.inside;
        const released = await manager.sweepIdle(idleDays, { localOnly: !this.enabled });
        for (const id of released) {await this.inside.resolveChats(manager.get(id)!);}
        return released;
    }

    /** Read every open sandbox pull request again; how many changed. */
    async refreshPullRequestStates(): Promise<number> {
        const { manager, rulesHost } = this.inside;
        const host = { ...rulesHost, pullRequestState: (url: string) => this.given.pullRequestState?.(url) };
        let count = 0;
        for (const record of manager.list()) {
            const changed = await runSandboxOp<unknown[]>('pullRequests.changed', { record }, host);
            if (!changed.length) {continue;}
            count += changed.length;
            manager.save(runSandboxOpSync('pullRequests.recordChanged', { record: manager.get(record.id), changed }));
            await this.refreshUnpushed(record.id);
        }
        return count;
    }
}
