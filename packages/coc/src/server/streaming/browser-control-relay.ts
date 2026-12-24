import { randomUUID } from 'node:crypto';
import { isBrowserReadAction, LiveRelay, loadNativeLiveRelays, type RelayClient } from '@plusplusoneplusplus/coc-native';
import type { BrowserCommand, BrowserCommandResult, BrowserControlRuntime } from '@plusplusoneplusplus/coc-shared/coc';

export type BrowserRelayClient = RelayClient;

/** Approval memory consulted before an agent navigation loads (see `BrowserNavigationApprovals`). */
export interface BrowserNavigationApprovalStore {
    isAllowed(workspaceId: string, processId: string, site: string): boolean;
    allowOnce(workspaceId: string, processId: string, site: string): void;
    allowAlways(site: string): void;
    forgetConversation(workspaceId: string, processId: string): void;
}

/** A turn that may only look at the browser is limited to actions that read it. */
export function assertBrowserInputAllowed(command: BrowserCommand, inputAllowed = true): void {
    if (!inputAllowed && !isBrowserReadAction(command.action)) {
        throw new Error('demo-no-input: ask the user before acting in the browser');
    }
}

/**
 * Agent browser commands go to one desktop window; targeted messages never enter
 * the global broadcast/container event channel. Rust decides the routing, turns,
 * navigation prompts and human takeovers; this class reads the live settings and
 * the approval memory for it.
 */
export class BrowserControlRelay extends LiveRelay implements BrowserControlRuntime {
    private enabled = () => false;
    private navigationApprovalEnabled = () => true;
    private cursorOverlayEnabled = () => true;
    private humanTakeoverEnabled = () => false;
    private readonly turns = new WeakMap<AbortSignal, string>();
    private approvals: BrowserNavigationApprovalStore | undefined;

    constructor() { super(new (loadNativeLiveRelays().NativeBrowserRelay)()); }

    getEnabled(): boolean { return this.enabled(); }
    setEnabledGetter(getEnabled: () => boolean): void { this.enabled = getEnabled; }
    getHumanTakeoverEnabled(): boolean { return this.getEnabled() && this.humanTakeoverEnabled() === true; }
    setHumanTakeoverEnabledGetter(getEnabled: () => boolean): void { this.humanTakeoverEnabled = getEnabled; }
    /** Default-on: the desktop draws the AI cursor inside the controlled page. */
    getCursorOverlayEnabled(): boolean { return this.getEnabled() && this.cursorOverlayEnabled() !== false; }
    setCursorOverlayEnabledGetter(getEnabled: () => boolean): void { this.cursorOverlayEnabled = getEnabled; }
    /** Agent navigations to an unapproved root domain ask the user first; off allows every site. */
    getNavigationApprovalEnabled(): boolean { return this.getEnabled() && this.navigationApprovalEnabled() !== false; }
    setNavigationApprovalEnabledGetter(getEnabled: () => boolean): void {
        this.navigationApprovalEnabled = getEnabled;
        this.syncNavigationApprovalPolicy();
    }
    setNavigationApprovals(approvals: BrowserNavigationApprovalStore): void { this.approvals = approvals; }

    /** Forgets what the user allowed for a deleted chat. */
    forgetConversation(workspaceId: string, processId: string): void { this.approvals?.forgetConversation(workspaceId, processId); }

    protected override policy(): object {
        return {
            enabled: this.getEnabled() === true, takeover: this.getHumanTakeoverEnabled(),
            cursor: this.getCursorOverlayEnabled(), approval: this.getNavigationApprovalEnabled(),
        };
    }

    protected override allowSite({ allow, workspaceId, processId, site }: { allow: 'once' | 'always'; workspaceId: string; processId: string; site: string }): void {
        if (allow === 'always') this.approvals?.allowAlways(site);
        else this.approvals?.allowOnce(workspaceId, processId, site);
    }

    /** Re-applies every live policy; call on runtime config change. */
    syncPolicies(): void { this.run({ op: 'sync' }); }
    /** Turning approval off allows every navigation still waiting on the user. */
    syncNavigationApprovalPolicy(): void { this.run({ op: 'syncApproval' }); }

    finishProcess(workspaceId: string, processId: string): void {
        this.run({ op: 'finishProcess', workspaceId, processId });
    }

    /** Counts the chat's human takeovers; negative while the user holds the browser. */
    getHumanTakeoverRevision(workspaceId: string, processId: string): number | Promise<number> {
        return this.run<{ revision: number }>({ op: 'revision', workspaceId, processId }).revision;
    }
    /** Exact socket/turn validation prevents another window or conversation changing privacy ownership. */
    takeoverState(client: BrowserRelayClient, state: unknown): void { this.run({ op: 'takeoverState', state }, client); }

    advertise(client: BrowserRelayClient, workspaceId: unknown, focused: unknown, background?: unknown, humanTakeoverSupported?: unknown): void {
        this.run({ op: 'advertise', workspaceId, focused, background, humanTakeoverSupported }, client);
    }
    /** Clears the selected workspace; workspaces retained for active turns stay served. */
    clear(client: BrowserRelayClient, background?: unknown): void { this.run({ op: 'clear', background }, client); }
    disconnect(client: BrowserRelayClient): void { this.close(client); }

    reply(client: BrowserRelayClient, reply: unknown): void {
        this.run({ op: 'reply', reply }, client, (reply as { result?: unknown } | null | undefined)?.result);
    }
    /** A background action waits for the user's Switch back, which does not count toward the 60s limit. */
    waiting(client: BrowserRelayClient, id: unknown, waiting: unknown): void { this.run({ op: 'waiting', id, waiting }, client); }

    /**
     * The desktop host holds an agent-driven top-level navigation of an active turn.
     * Approved, exempt or ungated sites resume at once; otherwise the user is asked in
     * the conversation's chat and the turn's pending actions stop counting toward 60s.
     */
    navigationCheck(client: BrowserRelayClient, message: unknown): void {
        const { ask } = this.run<{ ask?: { workspaceId: string; processId: string; site: string } }>({ op: 'navigationCheck', message }, client);
        if (!ask) return;
        const allowed = this.approvals?.isAllowed(ask.workspaceId, ask.processId, ask.site) === true;
        this.run({ op: 'navigationCheck', message, allowed }, client);
    }
    /** The user's answer from the prompt card; "Deny" fails the turn's pending actions. */
    navigationAnswer(client: BrowserRelayClient, checkId: unknown, answer: unknown): void {
        this.run({ op: 'navigationAnswer', checkId, answer }, client);
    }

    execute(workspaceId: string, processId: string, command: BrowserCommand, selectedTab?: string, signal?: AbortSignal, controllingTurnId?: string, observedTakeoverRevision?: number, inputAllowed = true): Promise<BrowserCommandResult> {
        const id = randomUUID();
        const newTurnId = randomUUID();
        return this.call<BrowserCommandResult, { turnId: string }>({
            op: 'execute', id, newTurnId, workspaceId, processId, command, selectedTab, controllingTurnId,
            turnId: controllingTurnId ?? (signal && this.turns.get(signal)),
            observedTakeoverRevision, inputAllowed, aborted: signal?.aborted === true,
        }, 60_000, signal, ({ turnId }) => ({ op: 'abort', id, workspaceId, processId, turnId }), ({ turnId }) => {
            // Commands under one abort signal belong to one turn.
            if (signal && turnId === newTurnId) this.turns.set(signal, turnId);
        });
    }
}
