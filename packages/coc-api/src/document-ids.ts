/**
 * Opaque document ids (an artifacts root's File.path): base64url of
 * `["a", workspaceId, recordId]` for an artifact or canvas record.
 * Browser-safe; the server and clients share them.
 */
import { fromBase64Url, toBase64Url } from './automation-compat';

export type DocumentRef = { kind: 'artifact'; workspaceId: string; artifactId: string };

export function encodeDocumentId(ref: DocumentRef): string {
    return toBase64Url(JSON.stringify(['a', ref.workspaceId, ref.artifactId]));
}

/** What a document id names, or undefined when it isn't one. */
export function parseDocumentId(id: string): DocumentRef | undefined {
    try {
        const [k, workspaceId, rest] = JSON.parse(fromBase64Url(id)) as unknown[];
        if (typeof workspaceId === 'string' && typeof rest === 'string' && workspaceId && rest) {
            if (k === 'a') {return { kind: 'artifact', workspaceId, artifactId: rest };}
        }
    } catch { /* not a document id */ }
    return undefined;
}

/** The document id of an artifact or canvas record. */
export const recordDocumentId = (workspaceId: string, recordId: string) => encodeDocumentId({ kind: 'artifact', workspaceId, artifactId: recordId });
