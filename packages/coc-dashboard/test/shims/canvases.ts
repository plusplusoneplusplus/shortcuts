import { vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { FileSchema } from '@plusplusoneplusplus/coc-api';

// Artifact lists and extension canvases go over FileService / ExtensionService /
// ChatService, but some component tests fake them as `client.artifacts.list` and
// `client.canvases.<op>` on the client they hand in. Route
// `listArtifactFiles(client, ...)` to that fake, and
// `extensionCanvasesApi(client)` to `client.canvases.listCopilotExtensions` /
// `openCopilotExtensionByKey` / `runCopilotExtensionCommand` (an unfaked
// extension command is unhandled, so `/text` is sent as a message). Tests of
// features/canvas/canvasRecords itself call `vi.unmock` on it.
vi.mock('../../src/react/features/canvas/canvasRecords', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/features/canvas/canvasRecords')>();
    const routed = (area: 'canvases' | 'artifacts', real: (client: never) => unknown, defaults: Record<string, unknown> = {}) =>
        (client: Record<string, Record<string, unknown> | undefined>) => {
            const fake = client?.[area];
            let realApi: Record<PropertyKey, unknown> | undefined;
            const realOf = () => {
                try { realApi ??= real(client as never) as Record<PropertyKey, unknown>; } catch { realApi = {}; }
                return realApi;
            };
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    if (prop in defaults) return defaults[prop as string];
                    const value = realOf()[prop];
                    return value ?? (() => Promise.reject(new Error(`${area}.${String(prop)} is not faked in this test`)));
                },
            });
        };
    return {
        ...actual,
        // REST-era `client.artifacts.list(ws, { processId })` fakes answer summaries
        // ({ id, title, kind, language, updatedAt, processId }); hand them on as
        // proto artifact files.
        listArtifactFiles: (async (client: { artifacts?: { list?: (...args: unknown[]) => Promise<any[]> } }, ws: string, processId?: string) => {
            const list = client?.artifacts?.list;
            if (typeof list !== 'function') {return actual.listArtifactFiles(client as never, ws, processId);}
            const items = await list.call(client.artifacts, ws, processId ? { processId } : undefined);
            return items.map(a => ('$typeName' in a ? a : create(FileSchema, {
                path: a.id, name: a.title ?? '',
                ...(a.updatedAt && Number.isFinite(Date.parse(a.updatedAt)) ? { updatedAt: timestampFromDate(new Date(a.updatedAt)) } : {}),
                document: { format: a.kind ?? '', language: a.language ?? '', chatId: a.processId ?? '' },
            })));
        }) as typeof actual.listArtifactFiles,
        extensionCanvasesApi: routed('canvases', actual.extensionCanvasesApi as never, {
            runCopilotExtensionCommand: async () => ({ handled: false }),
        }) as unknown as typeof actual.extensionCanvasesApi,
    };
});
