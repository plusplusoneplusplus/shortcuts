/**
 * Opaque automation ids, built from a workspace and the schedule id within
 * it, and the scope an automation call takes for a workspace. Browser-safe.
 */
import { fromBase64Url, toBase64Url } from './base64url';

/** The automation id of a workspace's schedule: base64url of `[workspaceId, scheduleId]`. */
export function encodeAutomationId(workspaceId: string, scheduleId: string): string {
    return toBase64Url(JSON.stringify([workspaceId, scheduleId]));
}

/** The workspace and schedule an automation id names, or undefined when it isn't one. */
export function decodeAutomationId(id: string): { workspaceId: string; scheduleId: string } | undefined {
    try {
        const [workspaceId, scheduleId] = JSON.parse(fromBase64Url(id)) as unknown[];
        if (typeof workspaceId === 'string' && typeof scheduleId === 'string' && workspaceId && scheduleId) {return { workspaceId, scheduleId };}
    } catch { /* not an automation id */ }
    return undefined;
}

/** Project workspaces (`group-…`) scope by project; any other workspace is a repo. */
export function automationScope(workspaceId: string): { projectId: string } | { repoId: string } {
    return workspaceId.startsWith('group-') ? { projectId: workspaceId } : { repoId: workspaceId };
}
