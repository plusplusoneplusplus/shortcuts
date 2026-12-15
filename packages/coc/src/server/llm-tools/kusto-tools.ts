/**
 * Kusto tools share the host-owned execution runtime. `execute_kusto_query` returns
 * bounded structured results; `kusto_query` also persists an interactive canvas.
 * `execute_kusto_command` uses fresh foreground approval for management commands.
 * All are gated by `kusto.enabled` during tool assembly.
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { CanvasStore } from '../canvas/canvas-store';
import {
    createEmptyKustoState,
    serializeKustoState,
} from '../canvas/kusto-state';
import type { KustoChartConfig, KustoChartType } from '@plusplusoneplusplus/coc-shared/coc';
import { runKustoCanvas } from '../kusto/kusto-service';
import { executeKustoQuery, executeKustoCommand, type KustoQueryParams, type KustoCommandParams, type KustoCommandClientFactory, type KustoClientFactory } from '../kusto/kusto-exec';
import { emitCanvasUpdated } from '../streaming/sse-handler';

// ============================================================================
// Types
// ============================================================================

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

/** Run a Kusto query and persist the result as a new/updated Kusto canvas. */
export interface KustoQueryArgs {
    query?: string;
    clusterUrl?: string;
    database?: string;
    /** Existing Kusto canvas to update. Omit to create a new one. */
    canvasId?: string;
    /** Title for a newly created Kusto canvas. */
    title?: string;
    /** Optional initial chart config applied on first open. */
    chartConfig?: KustoChartConfig;
}

/** How many result rows are echoed back to the model for reasoning (AC-03, N=50). */
export const KUSTO_QUERY_ROW_SAMPLE = 50;

const VALID_CHART_TYPES: readonly KustoChartType[] = ['line', 'bar', 'scatter', 'pie', 'stackedArea'];

/** Coerce/validate a caller-supplied chart config; returns undefined when absent/invalid. */
function normalizeChartConfig(raw: KustoChartConfig | undefined): KustoChartConfig | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    if (!VALID_CHART_TYPES.includes(raw.type)) return undefined;
    const config: KustoChartConfig = { type: raw.type };
    if (typeof raw.x === 'string') config.x = raw.x;
    if (Array.isArray(raw.y)) config.y = raw.y.filter((c): c is string => typeof c === 'string');
    if (typeof raw.series === 'string') config.series = raw.series;
    return config;
}

// ============================================================================
// Tool Factory
// ============================================================================

export function createKustoTools(deps: KustoToolsDeps): { kustoQuery: Tool<unknown>; executeKustoQuery: Tool<unknown>; executeKustoCommand: Tool<unknown> } {
    const store = deps.canvasStore ?? new CanvasStore(deps.dataDir);

    const emitUpdate = (canvasId: string, title: string, revision: number): void => {
        if (deps.processStore && deps.processId) {
            emitCanvasUpdated(deps.processStore, deps.processId, { canvasId, title, revision, editor: 'ai', canvasType: 'kusto' });
        }
    };

    /** Shared by `execute_kusto_query` and `kusto_query`: live enablement plus turn cancellation. */
    const runQuery = async (params: KustoQueryParams, signal?: AbortSignal) => {
        if (deps.getEnabled && !deps.getEnabled()) throw new Error('Kusto is disabled on the server host.');
        return executeKustoQuery(params, { clientFactory: deps.clientFactory, signal });
    };

    const executeQuery = defineTool<Pick<KustoQueryArgs, 'query' | 'clusterUrl' | 'database'>>('execute_kusto_query', {
        description:
            'Execute a read-only KQL query against Azure Data Explorer using the owning server\'s selected '
            + 'account. Returns JSON-safe columns, rows, rowCount before truncation, and truncated, bounded '
            + 'to 10,000 rows and 8 MiB. Does not create or update a canvas. Management commands are rejected.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Read-only KQL query text.' },
                clusterUrl: { type: 'string', description: 'Cluster URL, e.g. "https://help.kusto.windows.net".' },
                database: { type: 'string', description: 'Database name.' },
            },
            required: ['query', 'clusterUrl', 'database'],
            additionalProperties: false,
        },
        handler: async (args, invocation) => {
            const query = typeof args?.query === 'string' ? args.query : '';
            const clusterUrl = typeof args?.clusterUrl === 'string' ? args.clusterUrl : '';
            const database = typeof args?.database === 'string' ? args.database : '';
            if (!query.trim()) return { success: false, error: 'query is required' };
            if (!clusterUrl.trim()) return { success: false, error: 'clusterUrl is required' };
            if (!database.trim()) return { success: false, error: 'database is required' };
            try {
                const result = await runQuery({ query, clusterUrl, database }, invocation?.signal);
                return { success: true, ...result };
            } catch (error) {
                return { success: false, error: error instanceof Error ? error.message : String(error) };
            }
        },
    });

    // This fixed tool name is always gated by applyLlmToolApprovalGate, including
    // unattended owner scripts. No model-supplied approval field is accepted.
    const executeCommand = defineTool<KustoCommandParams>('execute_kusto_command', {
        description: 'Execute a Kusto management command using the owning server account. '
            + 'Requires fresh explicit approval in a foreground chat for every call. '
            + 'Unavailable to background scripts. Returns bounded JSON-safe results without saving a canvas.',
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'Management command text beginning with a dot.' },
                clusterUrl: { type: 'string', description: 'Azure Data Explorer cluster URL.' },
                database: { type: 'string', description: 'Database name.' },
            },
            required: ['command', 'clusterUrl', 'database'],
            additionalProperties: false,
        },
        handler: async (args, invocation) => {
            const command = typeof args?.command === 'string' ? args.command : '';
            const clusterUrl = typeof args?.clusterUrl === 'string' ? args.clusterUrl : '';
            const database = typeof args?.database === 'string' ? args.database : '';
            if (!command.trim()) return { success: false, error: 'command is required' };
            if (!clusterUrl.trim()) return { success: false, error: 'clusterUrl is required' };
            if (!database.trim()) return { success: false, error: 'database is required' };
            try {
                if (deps.getEnabled && !deps.getEnabled()) throw new Error('Kusto is disabled on the server host.');
                const result = await executeKustoCommand({ command, clusterUrl, database }, {
                    clientFactory: deps.commandClientFactory, signal: invocation?.signal,
                });
                return { success: true, ...result };
            } catch (error) {
                return { success: false, error: error instanceof Error ? error.message : String(error) };
            }
        },
    });

    const kustoQuery = defineTool<KustoQueryArgs>('kusto_query', {
        description:
            'Run a Kusto (KQL) query for the user against an Azure Data Explorer cluster and show the '
            + 'result as an interactive Kusto query canvas (editable query, result table, native charts) '
            + 'in the side panel. The query runs server-side via the official Kusto SDK using the machine\'s '
            + 'existing az login — you do NOT shell out to a CLI. Provide query, clusterUrl (e.g. '
            + '"https://help.kusto.windows.net"), and database. Omit canvasId to create a new Kusto canvas, or '
            + 'pass canvasId to re-run/update an existing one. Optionally pass an initial chartConfig. Returns '
            + 'the column schema, a sample of the first rows, the total row count, and a `canvas://<id>` embed '
            + 'link — put that link in your reply so the Kusto canvas renders inline. The user can then tweak the '
            + 'query and re-run it themselves without another AI turn.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'The KQL query text to execute.' },
                clusterUrl: { type: 'string', description: 'Cluster URL, e.g. "https://help.kusto.windows.net".' },
                database: { type: 'string', description: 'Database name to run the query against.' },
                canvasId: { type: 'string', description: 'Existing Kusto canvas to update. Omit to create a new one.' },
                title: { type: 'string', description: 'Title for a newly created Kusto canvas (create only).' },
                chartConfig: {
                    type: 'object',
                    description: 'Optional initial chart config applied on first open.',
                    properties: {
                        type: { type: 'string', enum: ['line', 'bar', 'scatter', 'pie', 'stackedArea'] },
                        x: { type: 'string', description: 'Column name for the x-axis / category.' },
                        y: { type: 'array', items: { type: 'string' }, description: 'Numeric column name(s) for the y-axis.' },
                        series: { type: 'string', description: 'Optional column to split into a series / group-by.' },
                    },
                    required: ['type'],
                },
            },
            required: ['query', 'clusterUrl', 'database'],
        },
        handler: async (args, invocation) => {
            const a = args ?? ({} as KustoQueryArgs);
            const query = typeof a.query === 'string' ? a.query : '';
            const clusterUrl = typeof a.clusterUrl === 'string' ? a.clusterUrl : '';
            const database = typeof a.database === 'string' ? a.database : '';

            if (!query.trim()) return { success: false, error: 'query is required' };
            if (!clusterUrl.trim()) return { success: false, error: 'clusterUrl is required' };
            if (!database.trim()) return { success: false, error: 'database is required' };

            const chartConfig = normalizeChartConfig(a.chartConfig);

            // Resolve the target canvas: an existing Kusto canvas, or a fresh one.
            let canvasId = a.canvasId;
            if (canvasId) {
                const existing = store.getCanvas(deps.workspaceId, canvasId);
                if (!existing) {
                    return { success: false, error: `Canvas not found: ${canvasId}` };
                }
                if (existing.type !== 'kusto') {
                    return { success: false, error: `Canvas ${canvasId} is not a Kusto canvas (type: ${existing.type})` };
                }
            } else {
                try {
                    const seed = createEmptyKustoState({
                        query,
                        clusterUrl,
                        database,
                        ...(chartConfig ? { chartConfig } : {}),
                    });
                    const created = store.createCanvas({
                        workspaceId: deps.workspaceId,
                        title: (a.title && a.title.trim()) || 'Kusto Query',
                        content: serializeKustoState(seed),
                        type: 'kusto',
                        processId: deps.processId,
                        editor: 'ai',
                    });
                    canvasId = created.id;
                } catch (err) {
                    return { success: false, error: err instanceof Error ? err.message : String(err) };
                }
            }

            const outcome = await runKustoCanvas(store, deps.workspaceId, canvasId, {
                editor: 'ai',
                overrides: { query, clusterUrl, database },
                executeQuery: params => runQuery(params, invocation?.signal),
                // A cancelled turn must not write a late result or abort error into the canvas.
                beforePersist: async () => invocation?.signal?.throwIfAborted(),
                ...(deps.now ? { now: deps.now } : {}),
            });

            if (!outcome.ok) {
                if (outcome.reason === 'not-found') return { success: false, error: `Canvas not found: ${canvasId}` };
                if (outcome.reason === 'wrong-type') return { success: false, error: `Canvas ${canvasId} is not a Kusto canvas` };
                return { success: false, error: outcome.error };
            }

            const { canvas, state } = outcome;
            const embed = `canvas://${canvas.id}`;
            emitUpdate(canvas.id, canvas.title, canvas.revision);

            // A stored error state (query/auth failure) is surfaced to the model
            // but is not a tool failure — the Kusto canvas persisted and renders.
            if (state.lastRun?.status === 'error') {
                return {
                    success: false,
                    error: state.lastRun.error ?? 'Query failed',
                    canvasId: canvas.id,
                    embed,
                    revision: canvas.revision,
                };
            }

            const rowSample = state.rows.slice(0, KUSTO_QUERY_ROW_SAMPLE);
            return {
                success: true,
                canvasId: canvas.id,
                revision: canvas.revision,
                embed,
                columns: state.columns,
                rowCount: state.lastRun?.rowCount ?? state.rows.length,
                truncated: state.truncated,
                rows: rowSample,
                rowSampleCount: rowSample.length,
                ...(chartConfig ? { chartConfig } : {}),
                created: !a.canvasId,
            };
        },
    });

    return { kustoQuery: kustoQuery as Tool<unknown>, executeKustoQuery: executeQuery as Tool<unknown>, executeKustoCommand: executeCommand as Tool<unknown> };
}
