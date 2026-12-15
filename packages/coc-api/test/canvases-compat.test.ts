import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import {
    DocumentKind, FileSchema, FileService, RecordConflict, canvasRecordOf, createCanvasesFacade, parseDocumentId, recordDocumentId,
    type UpdateFileRequest,
} from '../src';

const doc = (recordId: string, init: { kind?: DocumentKind; format?: string; revision?: string; updatedAt?: ReturnType<typeof timestampFromDate> } = {}) => create(FileSchema, {
    path: recordDocumentId('ws-1', recordId), name: recordId, revision: init.revision ?? '3',
    updatedAt: init.updatedAt ?? timestampFromDate(new Date('2026-12-14T01:00:00Z')),
    document: {
        kind: init.kind ?? DocumentKind.ARTIFACT, format: init.format ?? 'markdown', repoId: 'ws-1', chatId: 'chat-1', lastEditor: 'ai',
        createdAt: timestampFromDate(new Date('2026-12-13T01:00:00Z')),
    },
});

describe('canvases compat facade', () => {
    it('round-trips record ids and maps documents to the REST record shape', () => {
        expect(parseDocumentId(recordDocumentId('ws-1', 'a1'))).toEqual({ kind: 'artifact', workspaceId: 'ws-1', artifactId: 'a1' });
        expect(parseDocumentId('garbage')).toBeUndefined();
        expect(canvasRecordOf(doc('a1', { format: 'svg' }))).toEqual({
            id: 'a1', workspaceId: 'ws-1', title: 'a1', type: 'code', language: 'svg', revision: 3,
            createdAt: '2026-12-13T01:00:00.000Z', updatedAt: '2026-12-14T01:00:00.000Z', processId: 'chat-1', lastEditor: 'ai',
        });
    });

    it('lists artifacts and canvases together, saves with a mask, and turns ABORTED into a 409 conflict', async () => {
        const updates: UpdateFileRequest[] = [];
        const transport = createRouterTransport(router => router.service(FileService, {
            listFiles: req => ({
                files: req.canvases
                    ? [doc('q1', { kind: DocumentKind.CANVAS, format: 'kusto', updatedAt: timestampFromDate(new Date('2026-12-14T02:00:00Z')) })]
                    : [doc('a1')],
            }),
            getFile: req => ({ file: doc(parseDocumentId(req.path) ? 'q1' : 'x', { kind: DocumentKind.CANVAS }), content: '{}' }),
            updateFile: req => {
                updates.push(req);
                if (req.baseRevision === '1') {throw new ConnectError('document changed', Code.Aborted);}
                return { file: doc('a1', { revision: '4' }) };
            },
        }));
        const { canvases, artifacts } = createCanvasesFacade(createClient(FileService, transport));
        expect((await canvases.list('ws-1')).map(r => [r.id, r.type])).toEqual([['q1', 'kusto'], ['a1', 'markdown']]);
        expect(await canvases.save('ws-1', 'a1', { content: '# x', expectedRevision: 3 })).toMatchObject({ revision: 4, content: '# x' });
        expect(updates[0]).toMatchObject({ content: '# x', baseRevision: '3', updateMask: { paths: ['content'] } });
        await expect(canvases.save('ws-1', 'a1', { title: 'T', expectedRevision: 1 })).rejects.toBeInstanceOf(RecordConflict);
        expect(updates[1]?.updateMask?.paths).toEqual(['name']);
        // A canvas record read as an artifact is not found, like the old /artifacts routes.
        await expect(artifacts.get('ws-1', 'q1')).rejects.toMatchObject({ code: Code.NotFound });
    });
});
