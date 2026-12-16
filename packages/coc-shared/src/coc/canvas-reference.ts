/** A record's durable owner, independent of connection aliases and live checkouts. */
export interface CanvasReferenceOwner {
    serverIdentity: string;
    workspaceId: string;
    processId: string;
}

export interface CanvasReference {
    canvasId: string;
    artifact: boolean;
    owner?: CanvasReferenceOwner;
}

const RECORD_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const OWNER_ID = /^[a-z0-9][a-z0-9_-]{0,511}$/i;

/** Bare markers stay chat-local; report markers carry an exact source, never a URL. */
export function parseCanvasReference(href: string): CanvasReference | null {
    const match = /^(canvas|artifact):\/\/([^?]+)(?:\?(.+))?$/i.exec(href);
    if (!match || !RECORD_ID.test(match[2])) return null;
    const reference: CanvasReference = { canvasId: match[2], artifact: match[1].toLowerCase() === 'artifact' };
    if (match[3] === undefined) return reference;
    const params = new URLSearchParams(match[3]);
    const keys: string[] = [];
    params.forEach((_value, key) => keys.push(key));
    if (keys.sort().join(',') !== 'chat,server,workspace') return null;
    const serverIdentity = params.get('server')!;
    const workspaceId = params.get('workspace')!;
    const processId = params.get('chat')!;
    if (![serverIdentity, workspaceId, processId].every(value => OWNER_ID.test(value))) return null;
    return { ...reference, owner: { serverIdentity, workspaceId, processId } };
}

export function buildCanvasReference(reference: CanvasReference): string {
    const { owner } = reference;
    const suffix = owner ? `?${new URLSearchParams({
        server: owner.serverIdentity, workspace: owner.workspaceId, chat: owner.processId,
    })}` : '';
    const href = `${reference.artifact ? 'artifact' : 'canvas'}://${reference.canvasId}${suffix}`;
    if (!parseCanvasReference(href)) throw new Error('Invalid artifact or canvas reference');
    return href;
}
