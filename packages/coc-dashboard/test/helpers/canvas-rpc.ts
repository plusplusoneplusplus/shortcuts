/**
 * Fakes for artifact and canvas records, which the dashboard reads and writes
 * over FileService ARTIFACTS roots (features/canvas/canvasRecords).
 *
 * - {@link recordFile} / {@link recordDoc} build a record's proto `File` (proto
 *   JSON for RPC answers, or the message itself plus `content` for components
 *   handed a loaded record) from the record's fields.
 * - {@link recordsFetch} is a fake `fetch` that answers the FileService calls a
 *   record makes from handlers that see the RPC request (proto JSON) and answer
 *   `{ file, content }` (GetFile / UpdateFile / CreateFile / RunCanvas) or a
 *   list of files (ListFiles); answers are trimmed to each response's fields.
 *   GetFile with a `revision` goes to `getVersion`, ListFiles with `versions` to
 *   `listVersions`, ListFiles of live canvases to `listCanvases`. A handler that throws {@link rpcError} answers that code.
 * - {@link recordsClient} is a fake CocClient whose RPCs go to such a fetch.
 */

import { expect } from 'vitest';
import { create, fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { FileSchema, recordDocumentId, type File } from '@plusplusoneplusplus/coc-api';
import type { CanvasDoc } from '../../src/react/features/canvas/canvasRecords';
import { rpcFetch, type RpcHandler } from './rpc-fetch';

export { rpcError } from './rpc-fetch';

export interface RecordFields {
    id: string;
    workspaceId?: string;
    title?: string;
    /** The document format ("markdown", "code", "kusto", ...). */
    type?: string;
    language?: string;
    mimeType?: string;
    revision?: number;
    createdAt?: string;
    updatedAt?: string;
    /** The chat that wrote it. */
    processId?: string;
    lastEditor?: string;
    content?: string;
}

type Json = any;

/** The document id (artifacts-root path) of a record. */
export const docPath = (workspaceId: string, recordId: string) => recordDocumentId(workspaceId, recordId);

/** The record's artifacts-root file, as proto JSON. */
export function recordFile(f: RecordFields): Json {
    return {
        path: docPath(f.workspaceId ?? 'ws-1', f.id),
        name: f.title ?? '',
        ...(f.revision !== undefined ? { revision: String(f.revision) } : {}),
        ...(f.updatedAt ? { updatedAt: f.updatedAt } : {}),
        document: {
            format: f.type ?? 'markdown',
            ...(f.language ? { language: f.language } : {}),
            ...(f.mimeType ? { mimeType: f.mimeType } : {}),
            ...(f.processId ? { chatId: f.processId } : {}),
            ...(f.lastEditor ? { lastEditor: f.lastEditor } : {}),
            ...(f.createdAt ? { createdAt: f.createdAt } : {}),
        },
    };
}

/** A loaded record as components receive it: the proto file plus its content. */
export function recordDoc(f: RecordFields): CanvasDoc {
    return { ...fromJson(FileSchema, recordFile(f) as JsonValue), content: f.content ?? '' };
}

/** The proto file of a record (a list entry or version). */
export function recordFileMessage(f: RecordFields): File {
    return fromJson(FileSchema, recordFile(f) as JsonValue);
}

/** A GetFile / RunCanvas answer for a record. */
export function recordAnswer(f: RecordFields): { file: Json; content: string } {
    return { file: recordFile(f), content: f.content ?? '' };
}

/** Matches an RPC request on a record: its document path plus any other fields. */
export function recordRequest(workspaceId: string, recordId: string, fields: Record<string, unknown> = {}) {
    return expect.objectContaining({ path: docPath(workspaceId, recordId), ...fields });
}

/** An answer: `{ file, content }` (proto JSON), record fields, or a loaded record ({@link recordDoc}). */
type Answer = { file?: Json; content?: string } | RecordFields | CanvasDoc;
type ListAnswer = Json[] | { files: Json[] };

export interface RecordsFake {
    getFile?: (request: Json) => Answer | Promise<Answer>;
    getVersion?: (request: Json) => Answer | Promise<Answer>;
    updateFile?: (request: Json) => Answer | Promise<Answer>;
    createFile?: (request: Json) => Answer | Promise<Answer>;
    runCanvas?: (request: Json) => Answer | Promise<Answer>;
    /** ListFiles of a workspace's artifacts; its live canvases (`canvases: true`) go to `listCanvases`, else list nothing. */
    listFiles?: (request: Json) => ListAnswer | Promise<ListAnswer>;
    listCanvases?: (request: Json) => ListAnswer | Promise<ListAnswer>;
    listVersions?: (request: Json) => ListAnswer | Promise<ListAnswer>;
}

/** An answer given as record fields becomes `{ file, content }`. */
const answerOf = (a: Answer | undefined): { file?: Json; content?: string } =>
    a && '$typeName' in a ? { file: toJson(FileSchema, a as File), content: (a as CanvasDoc).content } :
    a && 'id' in a && typeof (a as RecordFields).id === 'string' && !('file' in a) ? recordAnswer(a as RecordFields) : (a as { file?: Json; content?: string }) ?? {};
const fileOnly = (a: Answer | undefined) => ({ file: answerOf(a).file });
const withContent = (a: Answer | undefined) => { const { file, content } = answerOf(a); return { file, content: content ?? '' }; };
const filesOf = (l: ListAnswer | undefined) => ({
    files: (Array.isArray(l) ? l : l?.files ?? []).map(f => (f && '$typeName' in f ? toJson(FileSchema, f) : f && typeof f.id === 'string' && !('path' in f) ? recordFile(f) : f)),
});

/** FileService handlers (by `FileService/<Method>`) for a records fake. */
export function recordsHandlers(fake: RecordsFake): Record<string, RpcHandler> {
    const missing = (name: string) => () => { throw Object.assign(new Error(`${name} is not faked in this test`), { rpcCode: 'unimplemented' }); };
    return {
        'FileService/GetFile': async req => withContent(await (req.revision ? (fake.getVersion ?? missing('getVersion')) : (fake.getFile ?? missing('getFile')))(req)),
        'FileService/UpdateFile': async req => fileOnly(await (fake.updateFile ?? missing('updateFile'))(req)),
        'FileService/CreateFile': async req => fileOnly(await (fake.createFile ?? missing('createFile'))(req)),
        'FileService/RunCanvas': async req => withContent(await (fake.runCanvas ?? missing('runCanvas'))(req)),
        'FileService/ListFiles': async req => filesOf(await (
            req.versions ? (fake.listVersions ?? missing('listVersions'))
                : req.canvases ? (fake.listCanvases ?? (() => []))
                    : (fake.listFiles ?? missing('listFiles')))(req)),
    };
}

/** A fake fetch answering a records fake's FileService calls (others go to `fallback`). */
export function recordsFetch(fake: RecordsFake, fallback?: Parameters<typeof rpcFetch>[1]) {
    return rpcFetch(recordsHandlers(fake), fallback);
}

/**
 * A fake CocClient whose record RPCs go to a records fake, `handlers` answer
 * other RPCs (by `Service/Method`) and anything else goes to the global fetch;
 * `extra` adds other client areas.
 */
export function recordsClient<T extends object>(fake: RecordsFake, extra?: T, handlers: Record<string, RpcHandler> = {}) {
    const fetch = rpcFetch({ ...recordsHandlers(fake), ...handlers }, (url, init) => globalThis.fetch(url, init));
    return { ...(extra ?? {}), options: { baseUrl: '', apiBasePath: '/api', fetch } } as T & { options: { baseUrl: string; apiBasePath: string; fetch: ReturnType<typeof rpcFetch> } };
}

/** An empty proto file, for tests that only need a `File` shape. */
export const emptyFile = (): File => create(FileSchema);
