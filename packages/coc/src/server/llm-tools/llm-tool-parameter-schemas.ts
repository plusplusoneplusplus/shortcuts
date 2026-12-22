/**
 * A compact, structural mirror of each toggleable LLM tool's input-schema
 * `parameters`, used purely to derive the additive `params` display metadata
 * surfaced on the workspace LLM Tools settings page.
 *
 * Why a mirror instead of importing the live schemas?
 *  - The real schemas are declared inline inside each `defineTool()` call, and
 *    several factories build heavyweight dependencies at construction time
 *    (e.g. the Kusto tool resolves cluster config). The settings route must NOT
 *    instantiate tools just to read a schema.
 *  - This module is display-only: it never affects tool execution, validation,
 *    provider routing, or persisted preferences (per the feature's scope).
 *
 * Only the structure the compact summary cares about is mirrored — property
 * names, JSON-schema `type`, and the `required` list. Descriptions, defaults,
 * enums, and bounds are intentionally omitted because `summarizeToolParameters`
 * ignores them.
 *
 * KEEP IN SYNC: when a tool's `parameters` gains/loses a property or changes a
 * property's type or required-ness, update the matching entry here. The
 * `llm-tool-parameter-schemas` drift-guard test compares the summaries derived
 * here against the live tool schemas for every tool that is cheap to construct.
 *
 * Tools with no entry here intentionally render as "parameters unavailable".
 */

import type { LlmToolMeta } from './llm-tool-registry';
import { summarizeToolParameters } from './llm-tool-parameters';
import { BROWSER_TOOL_PARAMETERS } from '@plusplusoneplusplus/coc-native';

/**
 * Mirror of each tool's input-schema structure, keyed by the tool name as
 * registered in {@link LLM_TOOL_REGISTRY}.
 */
export const LLM_TOOL_PARAMETER_SCHEMAS: Record<string, Record<string, unknown>> = {
    browser: BROWSER_TOOL_PARAMETERS,
    pad_set: {
        type: 'object',
        properties: {
            key: { type: 'string' },
            value: { type: 'string' },
        },
        required: ['key', 'value'],
    },
    suggest_follow_ups: {
        type: 'object',
        properties: {
            suggestions: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
        },
        required: ['suggestions'],
    },
    react: {
        type: 'object',
        properties: { emoji: { type: 'string' } },
        required: ['emoji'],
    },
    update_checklist: {
        type: 'object',
        properties: {
            title: { type: 'string' },
            steps: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, status: { type: 'string', enum: ['done', 'in_progress', 'pending'] } }, required: ['text', 'status'] } },
        },
        required: ['steps'],
    },
    search_conversations: {
        type: 'object',
        properties: {
            query: { type: 'string' },
            title: { type: 'string' },
            source: { type: 'string', enum: ['registered', 'dashboard'] },
            target: {
                type: 'object',
                properties: { serverIdentity: { type: 'string' }, workspaceId: { type: 'string' } },
                required: ['serverIdentity', 'workspaceId'], additionalProperties: false,
            },
            workspaceId: { type: 'string' },
            since: { type: 'string' },
            until: { type: 'string' },
            limit: { type: 'number' },
            offset: { type: 'number' },
            summarize: { type: 'boolean' },
            include_archived: { type: 'boolean' },
        },
        required: [],
    },
    get_conversation: {
        type: 'object',
        properties: {
            processId: { type: 'string' },
            workspaceId: { type: 'string' },
            maxChars: { type: 'number' },
            includeToolCalls: { type: 'boolean' },
            fromTurn: { type: 'number' },
            toTurn: { type: 'number' },
        },
        required: ['processId'],
    },
    create_pull_request: {
        type: 'object',
        properties: {
            repositoryWorkspaceId: { type: 'string' },
            repository: { type: 'string' },
            title: { type: 'string' },
            body: { type: 'string' },
            base: { type: 'string' },
            draft: { type: 'boolean' },
            autoFix: { type: 'boolean', description: 'Explicitly authorize Auto-fix CI & conflicts for this PR, including commits/pushes in the existing owner chat. False/omitted preserves existing CI-only authority.' },
            autoMerge: { type: 'boolean' },
            mergeMethod: { type: 'string' },
            commits: { type: 'array', items: { type: 'string' } },
        },
        required: ['title'],
    },
    send_message: {
        type: 'object',
        properties: {
            project: { type: 'string' },
            thread: { type: 'string' },
            content: { type: 'string' },
            repos: { type: 'array', items: { type: 'object' } },
            server: { type: 'string' },
            workspaceId: { type: 'string' },
            mode: { type: 'string', enum: ['ask', 'autopilot', 'ralph'] },
            entryPoint: { type: 'string' },
            title: { type: 'string' },
            model: { type: 'string' },
            provider: { type: 'string' },
            effortTier: { type: 'string' },
            priority: { type: 'string' },
            attachments: { type: 'array', items: { type: 'string' } },
        },
        required: ['content'],
    },
    cancel_thread: {
        type: 'object',
        properties: {
            thread: { type: 'string' },
            workspaceId: { type: 'string' },
        },
        required: ['thread'],
    },
    list_workspaces: {
        type: 'object',
        properties: {
            query: { type: 'string' },
            source: { type: 'string', enum: ['registered', 'dashboard'] },
        },
    },
    list_remote_servers: {
        type: 'object',
        properties: {},
    },
    update_remote_server: {
        type: 'object',
        properties: {
            server: { type: 'string' },
            action: { type: 'string', enum: ['reconnect'] },
        },
        required: ['server', 'action'],
    },
    manage_sandbox: {
        type: 'object',
        properties: {
            server: { type: 'string' },
            action: { type: 'string', enum: ['list', 'close', 'delete'] },
            sandbox: { type: 'string' },
            force: { type: 'boolean' },
        },
        required: ['action'],
    },
    list_projects: {
        type: 'object',
        properties: {},
    },
    add_sandbox_repo: {
        type: 'object',
        properties: { repo: { type: 'string' } },
        required: ['repo'],
    },
    ask_user: {
        type: 'object',
        properties: {
            questions: { type: 'array', items: { type: 'object' } },
            close: { type: 'array', items: { type: 'object' } },
        },
    },
    scheduleWakeup: {
        type: 'object',
        properties: {
            prompt: { type: 'string' },
            delay: { type: ['string', 'number'] },
            model: { type: 'string' },
        },
        required: ['prompt', 'delay'],
    },
    list_canvas_capabilities: { type: 'object', properties: {}, required: [] },
    manage_canvas: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['open', 'close', 'reload', 'delete'] },
            canvasId: { type: 'string' }, input: { type: 'object' }, instanceId: { type: 'string' },
        },
        required: ['action'],
    },
    invoke_canvas_action: {
        type: 'object',
        properties: {
            instanceId: { type: 'string' }, actionName: { type: 'string' }, input: { type: 'object' },
        },
        required: ['instanceId', 'actionName'],
    },
    write_artifact: {
        type: 'object',
        properties: {
            artifactId: { type: 'string' },
            title: { type: 'string' },
            content: { type: 'string' },
            edits: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        oldText: { type: 'string' },
                        newText: { type: 'string' },
                    },
                    required: ['oldText', 'newText'],
                },
            },
            kind: { type: 'string' },
            language: { type: 'string' },
            purpose: { type: 'string' },
            expectedRevision: { type: 'number' },
        },
        required: [],
    },
    save_artifact_file: {
        type: 'object',
        properties: {
            sourcePath: { type: 'string' },
            title: { type: 'string' },
            artifactId: { type: 'string' },
            expectedRevision: { type: 'number' },
        },
        required: ['sourcePath'],
    },
    read_artifact: {
        type: 'object',
        properties: {
            artifactId: { type: 'string' },
        },
        required: ['artifactId'],
    },
    reply_artifact_comment: {
        type: 'object',
        properties: {
            artifactId: { type: 'string' },
            commentId: { type: 'string' },
            text: { type: 'string' },
            resolve: { type: 'boolean' },
        },
        required: ['artifactId', 'commentId', 'text'],
    },
    reply_page_comment: {
        type: 'object',
        properties: {
            commentId: { type: 'string' },
            text: { type: 'string' },
            fixed: { type: 'boolean' },
        },
        required: ['commentId', 'text'],
    },
    read_canvas: {
        type: 'object',
        properties: {
            canvasId: { type: 'string' },
        },
        required: ['canvasId'],
    },
    extension_canvas: {
        type: 'object', additionalProperties: false,
        properties: {
            sourcePath: { type: 'string' }, canvasId: { type: 'string' }, expectedRevision: { type: 'integer' },
            declaredCanvasId: { type: 'string' }, input: { type: 'object' },
            assets: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false,
                properties: { path: { type: 'string' }, sourcePath: { type: 'string' } }, required: ['path', 'sourcePath'] } },
        }, required: ['sourcePath'],
    },
    execute_kusto_query: {
        type: 'object',
        properties: {
            query: { type: 'string' },
            clusterUrl: { type: 'string' },
            database: { type: 'string' },
        },
        required: ['query', 'clusterUrl', 'database'],
    },
    execute_kusto_command: {
        type: 'object',
        properties: {
            command: { type: 'string' },
            clusterUrl: { type: 'string' },
            database: { type: 'string' },
        },
        required: ['command', 'clusterUrl', 'database'],
    },
    kusto_query: {
        type: 'object',
        properties: {
            query: { type: 'string' },
            clusterUrl: { type: 'string' },
            database: { type: 'string' },
            canvasId: { type: 'string' },
            title: { type: 'string' },
            chartConfig: {
                type: 'object',
                properties: {
                    type: { type: 'string' },
                    x: { type: 'string' },
                    y: { type: 'array', items: { type: 'string' } },
                    series: { type: 'string' },
                },
                required: ['type'],
            },
        },
        required: ['query', 'clusterUrl', 'database'],
    },
    system_one: {
        type: 'object',
        properties: {
            sources: { type: 'array', items: { type: 'object' } },
            questions: { type: 'object' },
        },
        required: ['sources', 'questions'],
    },
    query_pull_request: {
        type: 'object',
        properties: {
            provider: { type: 'string' },
            repository: { type: 'string' },
            // A single integer or an array of integers (`anyOf` in the live schema).
            ids: { anyOf: [{ type: 'integer' }, { type: 'array', items: { type: 'integer' } }] },
            status: { type: 'string' },
            author: { type: 'string' },
            ci: { type: 'string' },
            limit: { type: 'integer' },
            cursor: { type: 'string' },
        },
        required: ['provider', 'repository'],
    },
    tavily_web_search: {
        type: 'object',
        properties: {
            query: { type: 'string' },
            searchDepth: { type: 'string' },
            topic: { type: 'string' },
            maxResults: { type: 'number' },
            includeAnswer: { type: 'boolean' },
            includeRawContent: { type: 'boolean' },
            includeDomains: { type: 'array', items: { type: 'string' } },
            excludeDomains: { type: 'array', items: { type: 'string' } },
            days: { type: 'number' },
        },
        required: ['query'],
    },
    mcp_call: {
        type: 'object',
        properties: {
            server: { type: 'string' },
            tool: { type: 'string' },
            args: { type: 'object' },
        },
        required: ['server', 'tool'],
    },
    run_tool_script: {
        type: 'object',
        properties: {
            code: { type: 'string' },
        },
        required: ['code'],
    },
};

/**
 * Return a shallow copy of each tool meta augmented with the additive,
 * display-only `params` summary derived from {@link LLM_TOOL_PARAMETER_SCHEMAS}.
 *
 * - When a schema is available, `params` is attached (an empty array means the
 *   tool declares no parameters).
 * - When no schema is available (no map entry), `params` is left absent so
 *   clients render "parameters unavailable".
 *
 * The returned metas are fresh objects; the input registry is not mutated.
 */
export function withToolParameterMetadata(tools: readonly LlmToolMeta[]): LlmToolMeta[] {
    return tools.map((tool) => {
        const schema = LLM_TOOL_PARAMETER_SCHEMAS[tool.name];
        if (schema === undefined) {
            return { ...tool };
        }
        const params = summarizeToolParameters(schema);
        return params === undefined ? { ...tool } : { ...tool, params };
    });
}
