/** Per-invocation `pad_set` tool: the agent writes key facts to the chat's Chat Pad. It never reads it back. */
import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { ChatPadStore, PadValidationError, MAX_PAD_KEY_LENGTH, MAX_PAD_VALUE_LENGTH } from '../pad/pad-store';
import { emitPadUpdated } from '../streaming/sse-handler';

export interface PadToolsDeps {
    dataDir: string;
    workspaceId: string;
    processId: string;
    processStore?: ProcessStore;
    padStore?: ChatPadStore;
}

export interface PadSetArgs {
    key: string;
    value: string;
}

export function createPadSetTool(deps: PadToolsDeps): { tool: Tool<any> } {
    const store = deps.padStore ?? new ChatPadStore(deps.dataDir);

    const tool = defineTool<PadSetArgs>('pad_set', {
        description:
            'Save one short, reusable fact to the chat\'s pad — a sticky note the user keeps beside the chat. '
            + 'Use it for identifiers you see or find: account or tenant names, request/correlation/trace IDs, '
            + 'incident numbers, time windows, regions, resource IDs and key links. '
            + 'Do not save long text, secrets, tokens or passwords. '
            + 'Reuse the same key name to update a fact (keys match ignoring case, spaces, "_" and "-"); '
            + 'an empty value deletes the row. You cannot read the pad back.',
        parameters: {
            type: 'object',
            properties: {
                key: { type: 'string', description: `Short label, e.g. "Request ID" (max ${MAX_PAD_KEY_LENGTH} chars).` },
                value: { type: 'string', description: `Plain-text value (max ${MAX_PAD_VALUE_LENGTH} chars). Empty deletes the row.` },
            },
            required: ['key', 'value'],
        },
        handler: async (args: PadSetArgs) => {
            try {
                const { pad, action, row } = store.setValue(deps.workspaceId, deps.processId, String(args?.key ?? ''), String(args?.value ?? ''), 'ai');
                if (action !== 'unchanged' && deps.processStore) {
                    emitPadUpdated(deps.processStore, deps.processId, {
                        ...pad,
                        editor: 'ai',
                        changedRowIds: action === 'deleted' || !row ? [] : [row.id],
                    });
                }
                const label = row?.key ?? String(args?.key ?? '').trim();
                return action === 'deleted' || action === 'unchanged'
                    ? { success: true, action, message: `Removed from pad: ${label}` }
                    : { success: true, action, message: `Saved to pad: ${label}` };
            } catch (error) {
                if (error instanceof PadValidationError) return { success: false, error: error.message };
                throw error;
            }
        },
    });

    return { tool };
}
