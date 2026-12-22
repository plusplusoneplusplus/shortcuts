/**
 * Artifact and canvas records over FileService ARTIFACTS roots, aimed at the same server (and through the same fetch)
 * as the clone-aware `CocClient` the caller holds.
 *
 * A record is a proto {@link File} of the root (`name` is the title, `document` the format, language, owning chat and
 * last editor, `revision` the record revision); an opened one carries its text as a {@link CanvasDoc}. Errors are the
 * RPC's `ConnectError`s: a save on a stale revision is `Code.Aborted` ({@link isRecordConflict}), a missing or
 * forbidden record `NotFound` / `Unauthenticated` / `PermissionDenied` ({@link isRecordGone}).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import {
    FileService, RootKind, parseDocumentId, recordDocumentId, type File,
} from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../api/coc-client';
import { rpcTargetOf as targetOf, createRpcClient } from '../../api/rpc';
import { tr } from '../../../i18n';

/** An opened artifact or canvas: its artifacts-root file and its text (base64 for images). */
export type CanvasDoc = File & { content: string };

/** The artifacts root of one workspace (repo, project group or global), optionally one chat's records. */
export function artifactsRoot(workspaceId = '', chatId?: string) {
    return { kind: RootKind.ARTIFACTS, id: workspaceId, name: chatId ?? '' };
}

/** The FileService client behind a (clone-aware) CocClient. */
export function recordsRpc(client: CocClient) {
    return createRpcClient(FileService, targetOf(client));
}

/**
 * The record's type: the document format, with SVG artifacts reported as
 * `code` (their language is `svg`, see {@link canvasLanguageOf}).
 */
export function canvasTypeOf(file: Pick<File, 'document'> | null | undefined): string {
    const format = file?.document?.format ?? '';
    return format === 'svg' ? 'code' : format;
}

/** The code language hint (`svg` for SVG artifacts), or undefined. */
export function canvasLanguageOf(file: Pick<File, 'document'> | null | undefined): string | undefined {
    const d = file?.document;
    return d?.language || (d?.format === 'svg' ? 'svg' : undefined);
}

/** The record revision as a number (0 when unset). */
export function revisionOf(file: Pick<File, 'revision'> | null | undefined): number {
    return Number(file?.revision) || 0;
}

/** The chat that wrote the record, or undefined. */
export function chatIdOf(file: Pick<File, 'document'> | null | undefined): string | undefined {
    return file?.document?.chatId || undefined;
}

/** Last update, epoch ms (0 when unset). */
export function updatedAtMs(file: Pick<File, 'updatedAt'>): number {
    return file.updatedAt ? timestampMs(file.updatedAt) : 0;
}

/** Whether a save failed because the record moved on (a stale base revision). */
export function isRecordConflict(error: unknown): boolean {
    return error instanceof ConnectError && error.code === Code.Aborted;
}

/** Whether the server says the record is gone or off-limits, not merely unreachable. */
export function isRecordGone(error: unknown): boolean {
    return error instanceof ConnectError
        && (error.code === Code.NotFound || error.code === Code.Unauthenticated || error.code === Code.PermissionDenied);
}

/** An RPC failure's message as the server wrote it (without the Connect code prefix). */
export function recordErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof ConnectError) {return error.rawMessage || fallback;}
    return error instanceof Error ? error.message : fallback;
}

/** One record with its content. */
export async function getCanvas(client: CocClient, workspaceId: string, recordId: string): Promise<CanvasDoc> {
    const got = await recordsRpc(client).getFile({ root: artifactsRoot(), path: recordDocumentId(workspaceId, recordId) });
    return { ...got.file!, content: got.content };
}

/**
 * Writes a record's content and/or title, revision-checked against
 * `baseRevision` when given. A title-only save reads the record back.
 */
export async function saveCanvas(
    client: CocClient, workspaceId: string, recordId: string,
    request: { content?: string; title?: string; baseRevision?: number },
): Promise<CanvasDoc> {
    const paths = [...(request.content !== undefined ? ['content'] : []), ...(request.title !== undefined ? ['name'] : [])];
    if (!paths.length) {throw new ConnectError(tr('canvas.provideContentOrTitle'), Code.InvalidArgument);}
    const updated = await recordsRpc(client).updateFile({
        root: artifactsRoot(), path: recordDocumentId(workspaceId, recordId), content: request.content ?? '',
        file: { name: request.title ?? '' }, updateMask: { paths },
        baseRevision: request.baseRevision !== undefined ? String(request.baseRevision) : '',
    });
    // The update answers without content.
    return request.content !== undefined ? { ...updated.file!, content: request.content } : getCanvas(client, workspaceId, recordId);
}

/** Every record of the workspace (artifacts and live canvases), or of one chat in it, newest first. */
export async function listCanvases(client: CocClient, workspaceId: string, chatId?: string): Promise<File[]> {
    const rpc = recordsRpc(client);
    const [artifacts, live] = await Promise.all([false, true].map(canvases =>
        rpc.listFiles({ root: artifactsRoot(workspaceId, chatId), canvases })));
    return [...artifacts.files, ...live.files].sort((a, b) => updatedAtMs(b) - updatedAtMs(a));
}

/** A new Markdown artifact (`format: 'markdown'`) or a Kusto canvas (`format: 'kusto'`). */
export async function createCanvas(
    client: CocClient, workspaceId: string, request: { format: 'markdown' | 'kusto'; name: string; content: string; chatId?: string },
): Promise<CanvasDoc> {
    const created = await recordsRpc(client).createFile({
        root: artifactsRoot(workspaceId, request.chatId), format: request.format, name: request.name, content: request.content,
    });
    return { ...created.file!, content: request.content };
}

/** Runs a Kusto canvas's query, optionally replacing the stored query, cluster or database first. */
export async function runKustoCanvas(
    client: CocClient, workspaceId: string, recordId: string, overrides?: { query?: string; clusterUrl?: string; database?: string },
): Promise<CanvasDoc> {
    const ran = await recordsRpc(client).runCanvas({
        root: artifactsRoot(), path: recordDocumentId(workspaceId, recordId), op: { case: 'kusto', value: { ...overrides } },
    });
    return { ...ran.file!, content: ran.content };
}

/** The record's revisions, newest first, as files (`revision`, `name`, `document.lastEditor`, `updatedAt`). */
export async function listCanvasVersions(client: CocClient, workspaceId: string, recordId: string): Promise<File[]> {
    return (await recordsRpc(client).listFiles({ root: artifactsRoot(), path: recordDocumentId(workspaceId, recordId), versions: true })).files;
}

/** One past revision with its content. */
export async function getCanvasVersion(client: CocClient, workspaceId: string, recordId: string, revision: number): Promise<CanvasDoc> {
    const got = await recordsRpc(client).getFile({ root: artifactsRoot(), path: recordDocumentId(workspaceId, recordId), revision: String(revision) });
    return { ...got.file!, content: got.content };
}

/**
 * The artifacts (not live canvases) of a workspace, or of one chat in it, as
 * proto files of its ARTIFACTS root: `name` is the title, `document` carries
 * the format, language and making chat; {@link artifactIdOf} gives the record id.
 */
export async function listArtifactFiles(client: CocClient, workspaceId: string, processId?: string): Promise<File[]> {
    return (await recordsRpc(client).listFiles({ root: artifactsRoot(workspaceId, processId) })).files;
}

/** The record id of an artifacts-root file (its path is a document id). */
export function artifactIdOf(file: Pick<File, 'path'>): string {
    return parseDocumentId(file.path)?.artifactId ?? file.path;
}

/** The record id of an artifact or canvas file. */
export const canvasIdOf = artifactIdOf;
