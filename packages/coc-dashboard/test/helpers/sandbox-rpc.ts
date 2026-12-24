/**
 * Opt-in fake of SandboxService for component tests. Route the dashboard's
 * RPC clients for SandboxService here (other services stay real):
 *
 *     vi.mock('…/src/react/api/rpc', async (importOriginal) =>
 *         (await import('…/test/helpers/sandbox-rpc')).withSandboxRpc(await importOriginal()));
 *
 * then answer with `sandboxRpc.listSandboxThreads.mockResolvedValue({ threads: [sandboxThread({...})] })`.
 * Each fake is called with `(request, baseUrl)`: the server it was sent to
 * (undefined for the connected one).
 */
import { vi } from 'vitest';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { SandboxService, SandboxThreadSchema, SandboxThreadState, type SandboxThread } from '@plusplusoneplusplus/coc-api';

type Rpc = typeof import('../../src/react/api/rpc');

export const sandboxRpc = {
    listSandboxThreads: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({ threads: [] })),
    createSandboxThread: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({})),
    deleteSandboxThread: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({})),
    applySandboxThread: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({ results: [] })),
    getSandbox: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({})),
    updateSandbox: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({})),
    createSandboxPullRequests: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({ results: [] })),
    getSandboxCapacity: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({})),
    listThreadLocalFiles: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({ files: [] })),
    createThreadMove: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({})),
    listThreadMoves: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({ moves: [] })),
    deleteThreadMove: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({})),
};

/** Puts every fake back to its default answer and forgets its calls. */
export function resetSandboxRpc(): void {
    for (const fn of Object.values(sandboxRpc)) fn.mockReset();
    sandboxRpc.listSandboxThreads.mockImplementation(async () => ({ threads: [] }));
    sandboxRpc.applySandboxThread.mockImplementation(async () => ({ results: [] }));
    sandboxRpc.createSandboxPullRequests.mockImplementation(async () => ({ results: [] }));
    sandboxRpc.listThreadLocalFiles.mockImplementation(async () => ({ files: [] }));
    sandboxRpc.listThreadMoves.mockImplementation(async () => ({ moves: [] }));
    for (const fn of [sandboxRpc.createSandboxThread, sandboxRpc.deleteSandboxThread, sandboxRpc.getSandbox, sandboxRpc.updateSandbox, sandboxRpc.getSandboxCapacity, sandboxRpc.createThreadMove, sandboxRpc.deleteThreadMove]) {
        fn.mockImplementation(async () => ({}));
    }
}

export function withSandboxRpc(actual: Rpc): Rpc {
    return {
        ...actual,
        // Remembers which server a target names; tests often mock cocClient without options.
        rpcTargetForBaseUrl: ((baseUrl?: string) => {
            let target: ReturnType<Rpc['rpcTargetForBaseUrl']>;
            try { target = actual.rpcTargetForBaseUrl(baseUrl); } catch { target = { apiBase: '' }; }
            return Object.assign(target, { fakeBaseUrl: baseUrl });
        }) as Rpc['rpcTargetForBaseUrl'],
        createRpcClient: ((service: { typeName: string }, target?: { apiBase: string; fakeBaseUrl?: string }) => {
            if (service.typeName !== SandboxService.typeName) return actual.createRpcClient(service as never, target);
            const baseUrl = target?.fakeBaseUrl;
            return Object.fromEntries(Object.entries(sandboxRpc).map(([name, fn]) => [name, (req: unknown) => fn(req, baseUrl)]));
        }) as Rpc['createRpcClient'],
    };
}

/** An ISO time as a proto Timestamp. */
export const ts = (iso: string): Timestamp => timestampFromDate(new Date(iso));

/** A started sandbox thread, with fields overridden. */
export function sandboxThread(init: MessageInitShape<typeof SandboxThreadSchema> = {}): SandboxThread {
    return create(SandboxThreadSchema, { state: SandboxThreadState.STARTED, ...init });
}
