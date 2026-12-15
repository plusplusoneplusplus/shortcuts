import { getCocClientFor, getSpaCocClient } from '../../api/cocClient';
import { subscribeChatChanges } from '../../api/chatChanges';

export interface BrowserControlActivity {
    workspaceId: string;
    processId: string;
    tabId?: string;
    sourceBaseUrl?: string;
    routingRef?: string | null;
    turnId?: string;
}

const activities = new Map<string, BrowserControlActivity>();
const finishedProcesses = new Map<string, { workspaceId: string; sourceBaseUrl?: string }>();
const finishedTurns = new Set<string>();
const listeners = new Set<() => void>();
const key = (workspaceId: string, processId: string, sourceBaseUrl?: string) => JSON.stringify([sourceBaseUrl ?? '', workspaceId, processId]);
const notify = () => listeners.forEach(listener => listener());
const followedServers = new Set<string>();

/**
 * Follow the chats of a server (once per server, for the page's lifetime) so a
 * finished turn ends its activity even with no chat or badge mounted. Activities
 * follow their own server; the page follows its own from the start (App), so a
 * turn that finishes before its first delayed command is known too.
 */
export function followBrowserControlChats(sourceBaseUrl?: string): void {
    const server = sourceBaseUrl ?? '';
    if (followedServers.has(server) || typeof window === 'undefined') return;
    followedServers.add(server);
    subscribeChatChanges(sourceBaseUrl ? getCocClientFor(sourceBaseUrl) : getSpaCocClient(), change => {
        if (change.process) observeBrowserControlProcessUpdate({ type: 'process-updated', process: change.process }, sourceBaseUrl);
    });
}

export function observeBrowserControlProcessUpdate(message: unknown, sourceBaseUrl?: string): void {
    if (!message || typeof message !== 'object') return;
    const update = message as { type?: string; process?: { workspaceId?: string; id?: string; status?: string } };
    if (update.type !== 'process-updated') return;
    const process = update.process;
    if (typeof process?.workspaceId !== 'string' || typeof process.id !== 'string') return;
    if (process.status === 'running') {
        resumeBrowserControlActivity(process.workspaceId, process.id, sourceBaseUrl);
    } else if (process.status && ['completed', 'cancelled', 'failed', 'cancelling'].includes(process.status)) {
        // Tokenized desktop activity settles through the owning relay/main channel.
        if (activities.get(key(process.workspaceId, process.id, sourceBaseUrl))?.turnId) return;
        finishBrowserControlActivity(process.workspaceId, process.id, sourceBaseUrl);
    }
}

export function subscribeBrowserControlActivity(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function getBrowserControlActivity(workspaceId: string, tabId: string, sourceBaseUrl?: string): BrowserControlActivity | null {
    return Array.from(activities.values()).reverse().find(activity => activity.workspaceId === workspaceId && activity.tabId === tabId && activity.sourceBaseUrl === sourceBaseUrl) ?? null;
}

/** Command completion retains ownership until the conversation turn settles. */
export function startBrowserControlActivity(activity: BrowserControlActivity): boolean {
    if (!activity.workspaceId || !activity.processId) return false;
    followBrowserControlChats(activity.sourceBaseUrl);
    const id = key(activity.workspaceId, activity.processId, activity.sourceBaseUrl);
    if (activity.turnId ? finishedTurns.has(key(activity.workspaceId, activity.turnId, activity.sourceBaseUrl)) : finishedProcesses.has(id)) return false;
    const previous = activities.get(id);
    activities.delete(id);
    activities.set(id, {
        ...activity,
        tabId: activity.tabId ?? previous?.tabId,
        routingRef: activity.routingRef === undefined ? previous?.routingRef : activity.routingRef,
    });
    notify();
    return true;
}

/** Late command responses cannot restore a completed or cancelled turn. */
export function updateBrowserControlTab(workspaceId: string, processId: string, tabId: string, sourceBaseUrl?: string, turnId?: string): void {
    const id = key(workspaceId, processId, sourceBaseUrl);
    const activity = activities.get(id);
    if (!activity || !tabId || turnId && activity.turnId !== turnId) return;
    activities.delete(id);
    activities.set(id, { ...activity, tabId });
    notify();
}

export function finishBrowserControlActivity(workspaceId: string, processId: string, sourceBaseUrl?: string, turnId?: string): void {
    if (!workspaceId || !processId) return;
    followBrowserControlChats(sourceBaseUrl);
    const id = key(workspaceId, processId, sourceBaseUrl);
    const activity = activities.get(id);
    const finishedTurnId = turnId ?? activity?.turnId;
    if (finishedTurnId) finishedTurns.add(key(workspaceId, finishedTurnId, sourceBaseUrl));
    if (turnId && activity?.turnId !== turnId) return;
    finishedProcesses.set(id, { workspaceId, sourceBaseUrl });
    if (activities.delete(id)) notify();
}

/** Only an authoritative running-process notification begins another turn. */
export function resumeBrowserControlActivity(workspaceId: string, processId: string, sourceBaseUrl?: string): void {
    finishedProcesses.delete(key(workspaceId, processId, sourceBaseUrl));
}

export function removeBrowserControlActivity(workspaceId: string, processId: string, sourceBaseUrl: string | undefined, turnId?: string): void {
    const id = key(workspaceId, processId, sourceBaseUrl);
    if (activities.get(id)?.turnId === turnId && activities.delete(id)) notify();
}

export function clearBrowserControlActivities(workspaceId: string, sourceBaseUrl?: string): void {
    let changed = false;
    for (const [id, activity] of activities) {
        if (activity.workspaceId === workspaceId && activity.sourceBaseUrl === sourceBaseUrl) {
            activities.delete(id);
            changed = true;
        }
    }
    for (const [id, owner] of finishedProcesses) {
        if (owner.workspaceId === workspaceId && owner.sourceBaseUrl === sourceBaseUrl) finishedProcesses.delete(id);
    }
    if (changed) notify();
}
