/**
 * The owner of a retired Sentinel chat's to-do ledger. Only the composer's
 * leftover to-do context paths still name it; they are removed with them.
 */
export interface SentinelTodoOwner {
    /** The chat's parent workspace on its owning server (a repo or repo group). */
    ownerWorkspaceId: string;
    /** Concrete clone route for that owner; `null` pins page origin. */
    ownerRoutingRef?: string | null;
    /** The ledger key: the Sentinel chat's process id. */
    processId: string;
}

export function sentinelTodoOwnerKey(owner: SentinelTodoOwner): string {
    return `${owner.ownerRoutingRef ?? ''}\n${owner.ownerWorkspaceId}\n${owner.processId}`;
}
