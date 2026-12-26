/** Resolves workspace IDs to human-readable names using the AppContext workspace list. */

/**
 * Resolve a workspace ID to a display name. Checks the workspaces array first, then falls back to process-level
 * workspaceName, and finally the raw ID.
 */
export function resolveWorkspaceName(
    workspaceId: string | null | undefined,
    workspaceName: string | null | undefined,
    workspaces: any[]
): string | null {
    if (!workspaceId) return null;
    const ws = workspaces.find((w: any) => w.id === workspaceId);
    if (ws?.name) return ws.name;
    if (workspaceName) return workspaceName;
    return workspaceId;
}
