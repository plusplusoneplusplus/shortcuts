/**
 * Uploads a note attachment the way the dashboard does: FileService.CreateFile
 * with binary content on a NOTES root (through coc-api's notes facade), and
 * answers with an HTTP-like status and JSON body (`{ path }` on success,
 * `{ error }` otherwise) so suites can assert on either.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { FileService, createCocClient, createCocTransport, createNotesFilesFacade } from '@plusplusoneplusplus/coc-api';

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.PermissionDenied]: 403,
    [Code.NotFound]: 404,
};

export async function uploadNoteImage(
    baseUrl: string,
    workspaceId: string,
    body: { data?: string; root?: string; fileName?: string },
): Promise<{ status: number; body: string }> {
    const notes = createNotesFilesFacade(createCocClient(FileService, createCocTransport({ baseUrl })));
    try {
        const saved = await notes.uploadAttachment(workspaceId, body.data ?? '', body.root);
        return { status: 201, body: JSON.stringify(saved) };
    } catch (err) {
        if (err instanceof ConnectError) {return { status: STATUS[err.code] ?? 500, body: JSON.stringify({ error: err.rawMessage }) };}
        return { status: 400, body: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) };
    }
}
