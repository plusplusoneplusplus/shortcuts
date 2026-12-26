import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { isBrowserReadAction } from '@plusplusoneplusplus/coc-native';
import type { BrowserCommand, BrowserCommandResult, BrowserControlRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import type { FrontPageSockets } from './front-page-sockets';

/** A turn that may only look at the browser is limited to actions that read it. */
export function assertBrowserInputAllowed(command: BrowserCommand, inputAllowed = true): void {
    if (!inputAllowed && !isBrowserReadAction(command.action)) {
        throw new Error('demo-no-input: ask the user before acting in the browser');
    }
}

/**
 * Agent browser commands go to one desktop window. coc-server picks it and
 * decides turns, navigation prompts and human takeovers; this class tells it
 * the live settings and which chats finished or are gone.
 */
export class BrowserControlRelay implements BrowserControlRuntime {
    private enabled = () => false;
    private navigationApprovalEnabled = () => true;
    private cursorOverlayEnabled = () => true;
    private humanTakeoverEnabled = () => false;
    private readonly turnIds = new WeakMap<AbortSignal, string>();

    constructor(private readonly pages: FrontPageSockets) {}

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
        this.syncPolicies();
    }

    /** Re-applies every live setting; call on runtime config change. */
    syncPolicies(): void {
        this.pages.tell({
            policy: {
                enabled: this.getEnabled() === true, takeover: this.getHumanTakeoverEnabled(),
                cursor: this.getCursorOverlayEnabled(), approval: this.getNavigationApprovalEnabled(),
            },
            dataDir: path.resolve(this.pages.dataDir),
        });
    }

    finishProcess(workspaceId: string, processId: string): void { this.pages.tell({ finish: { workspaceId, processId } }); }

    /** Forgets what the user allowed for a deleted chat. */
    forgetConversation(workspaceId: string, processId: string): void { this.pages.tell({ forget: { workspaceId, processId } }); }

    /** Counts the chat's human takeovers; negative while the user holds the browser. */
    getHumanTakeoverRevision(workspaceId: string, processId: string): Promise<number> {
        return this.pages.takeovers({ workspaceId, processId });
    }

    execute(workspaceId: string, processId: string, command: BrowserCommand, selectedTab?: string, signal?: AbortSignal, controllingTurnId?: string, observedTakeoverRevision?: number, inputAllowed = true): Promise<BrowserCommandResult> {
        // Commands under one abort signal belong to one turn.
        const newTurnId = (signal && this.turnIds.get(signal)) ?? randomUUID();
        if (signal && !controllingTurnId) {this.turnIds.set(signal, newTurnId);}
        return this.pages.ask('execute', {
            workspaceId, processId, command, selectedTab, controllingTurnId, newTurnId,
            turnId: controllingTurnId, observedTakeoverRevision, inputAllowed,
        }, signal);
    }
}
