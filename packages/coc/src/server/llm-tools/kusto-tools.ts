/**
 * Kusto tools share the host-owned execution runtime. `execute_kusto_query` returns
 * bounded structured results; `kusto_query` also persists an interactive canvas.
 * `execute_kusto_command` uses fresh foreground approval for management commands:
 * its fixed name is always gated by applyLlmToolApprovalGate, including unattended
 * owner scripts, and no model-supplied approval field is accepted.
 * All are gated by `kusto.enabled` during tool assembly. `coc-server` runs them
 * itself when it serves the agents' tools (`rust/server/src/kusto`).
 */

import type { Tool, ToolInvocation } from '../../agents';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { LlmToolHost } from '@plusplusoneplusplus/coc-native';
import { CanvasStore } from '../canvas/canvas-store';
import { runKustoCanvas } from '../kusto/kusto-service';
import { executeKustoQuery, executeKustoCommand, type KustoQueryParams, type KustoCommandParams, type KustoCommandClientFactory, type KustoClientFactory } from '../kusto/kusto-exec';
import { canvasHost } from './canvas-tools';
import { nativeTool } from './native-tool';

export interface KustoToolsDeps {
    dataDir: string;
    workspaceId: string;
    /** Process the Kusto canvas is linked to; enables SSE events and panel discovery. */
    processId?: string;
    /** Process store used to emit `canvas-updated` SSE events. */
    processStore?: ProcessStore;
    /** Injectable store for tests. Defaults to a dataDir-backed `CanvasStore`. */
    canvasStore?: CanvasStore;
    /** Injectable Kusto SDK client factory (mocked in tests). */
    clientFactory?: KustoClientFactory;
    /** Separate management SDK contract, dispatched only after foreground approval. */
    commandClientFactory?: KustoCommandClientFactory;
    /** Live host enablement, checked before standalone execution (including mocks). */
    getEnabled?: () => boolean;
    /** Injectable clock for deterministic tests. */
    now?: () => string;
}

/** Result rows `kusto_query` echoes back to the model. */
const ROW_SAMPLE = 50;

export function createKustoTools(deps: KustoToolsDeps): { kustoQuery: Tool<unknown>; executeKustoQuery: Tool<unknown>; executeKustoCommand: Tool<unknown> } {
    const { workspaceId, clientFactory, commandClientFactory, now } = deps;
    const store = deps.canvasStore ?? new CanvasStore(deps.dataDir);
    const requireEnabled = () => {
        if (deps.getEnabled && !deps.getEnabled()) throw new Error('Kusto is disabled on the server host.');
    };

    const binding = {
        served: true,
        context: () => ({ workspaceId, processId: deps.processId }),
        host: canvasHost(store, deps),
        // Every execution follows its call's cancellation.
        invocationHost: (invocation?: ToolInvocation): LlmToolHost => {
            const signal = invocation?.signal;
            const query = async (params: KustoQueryParams) => {
                requireEnabled();
                return executeKustoQuery(params, { clientFactory, signal });
            };
            return {
                'kusto.query': query,
                'kusto.command': async (params: KustoCommandParams) => {
                    requireEnabled();
                    return executeKustoCommand(params, { clientFactory: commandClientFactory, signal });
                },
                'kusto.runCanvas': async (canvasId: string, overrides: KustoQueryParams) => {
                    const outcome = await runKustoCanvas(store, workspaceId, canvasId, {
                        editor: 'ai',
                        overrides,
                        executeQuery: query,
                        // A cancelled turn must not write a late result or abort error into the canvas.
                        beforePersist: async () => signal?.throwIfAborted(),
                        ...(now ? { now } : {}),
                    });
                    if (!outcome.ok) return outcome;
                    // The tool answers with a sample; the canvas keeps every row.
                    const { canvas: { id, title, revision, type }, state } = outcome;
                    return { ok: true, canvas: { id, title, revision, type }, state: { ...state, rows: state.rows.slice(0, ROW_SAMPLE) } };
                },
            };
        },
    };
    return {
        kustoQuery: nativeTool('kusto_query', binding),
        executeKustoQuery: nativeTool('execute_kusto_query', binding),
        executeKustoCommand: nativeTool('execute_kusto_command', binding),
    };
}
