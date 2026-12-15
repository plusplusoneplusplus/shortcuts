import { vi } from 'vitest';

// Artifact and canvas records go over FileService artifacts roots, but component tests fake
// them as `client.canvases.<op>` / `client.artifacts.<op>` (get, save, list,
// listVersions, run, ...) on the client they hand in. Route
// `canvasesApi(client)` / `artifactsApi(client)` to those fakes, and
// `extensionCanvasesApi(client)` to `client.canvases.listCopilotExtensions` /
// `openCopilotExtensionByKey` / `runCopilotExtensionCommand` (an unfaked
// extension command is unhandled, so `/text` is sent as a message). Tests of
// api/canvases itself call `vi.unmock` on it.
vi.mock('../../src/react/api/canvases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/canvases')>();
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
        canvasesApi: routed('canvases', actual.canvasesApi as never) as unknown as typeof actual.canvasesApi,
        artifactsApi: routed('artifacts', actual.artifactsApi as never) as unknown as typeof actual.artifactsApi,
        extensionCanvasesApi: routed('canvases', actual.extensionCanvasesApi as never, {
            runCopilotExtensionCommand: async () => ({ handled: false }),
        }) as unknown as typeof actual.extensionCanvasesApi,
    };
});
