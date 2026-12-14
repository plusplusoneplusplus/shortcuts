import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import {
    DocumentKind, DocumentSchema, DocumentService, RecordConflict, canvasRecordOf, createCanvasesFacade, parseDocumentId, recordDocumentId,
    type UpdateDocumentRequest,
} from '../src';

const doc = (recordId: string, init: Partial<Parameters<typeof create<typeof DocumentSchema>>[1]> = {}) => create(DocumentSchema, {
    id: recordDocumentId('ws-1', recordId), kind: DocumentKind.ARTIFACT, title: recordId, format: 'markdown', revision: '3',
    repoId: 'ws-1', chatId: 'chat-1', lastEditor: 'ai',
    updatedAt: timestampFromDate(new Date('2026-12-14T01:00:00Z')), createdAt: timestampFromDate(new Date('2026-12-13T01:00:00Z')),
    ...init,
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
        const updates: UpdateDocumentRequest[] = [];
        const transport = createRouterTransport(router => router.service(DocumentService, {
            listDocuments: req => ({
                documents: req.kind === DocumentKind.CANVAS
                    ? [doc('q1', { kind: DocumentKind.CANVAS, format: 'kusto', updatedAt: timestampFromDate(new Date('2026-12-14T02:00:00Z')) })]
                    : [doc('a1')],
            }),
            getDocument: req => ({ document: doc(parseDocumentId(req.id)!.kind === 'artifact' ? 'q1' : 'x', { kind: DocumentKind.CANVAS }), content: '{}' }),
            updateDocument: req => {
                updates.push(req);
                if (req.baseRevision === '1') {throw new ConnectError('document changed', Code.Aborted);}
                return { document: doc('a1', { revision: '4' }) };
            },
            createDocument: () => ({}), searchDocuments: () => ({}), deleteDocument: () => ({}), runDocument: () => ({}),
        }));
        const { canvases, artifacts } = createCanvasesFacade(createClient(DocumentService, transport));
        expect((await canvases.list('ws-1')).map(r => [r.id, r.type])).toEqual([['q1', 'kusto'], ['a1', 'markdown']]);
        expect(await canvases.save('ws-1', 'a1', { content: '# x', expectedRevision: 3 })).toMatchObject({ revision: 4, content: '# x' });
        expect(updates[0]).toMatchObject({ content: '# x', baseRevision: '3', updateMask: { paths: ['content'] } });
        await expect(canvases.save('ws-1', 'a1', { title: 'T', expectedRevision: 1 })).rejects.toBeInstanceOf(RecordConflict);
        expect(updates[1]?.updateMask?.paths).toEqual(['title']);
        // A canvas record read as an artifact is not found, like the old /artifacts routes.
        await expect(artifacts.get('ws-1', 'q1')).rejects.toMatchObject({ code: Code.NotFound });
    });
});
