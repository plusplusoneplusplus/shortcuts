/**
 * The old Admin > Prompts REST read (GET /api/admin/prompts) over
 * ExtensionService (EXTENSION_KIND_PROMPT), keeping the REST answer's shape,
 * so the dashboard's prompts list moves onto the RPC without changing its
 * shapes. Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import { ExtensionKind, type Extension, type ExtensionService } from './gen/coc/v1/extension_pb';

/** The REST shape (coc-client contracts/admin.ts BuiltInPrompt). */
export interface BuiltInPromptRecord {
    id: string;
    title: string;
    group: string;
    source: string;
    description: string;
    text: string;
}

export interface PromptsFacade {
    /** Every built-in prompt by id. */
    getPrompts(): Promise<Record<string, BuiltInPromptRecord>>;
}

const PREFIX = 'prompt:';

export function promptRecord(e: Extension): BuiltInPromptRecord {
    return {
        id: e.id.startsWith(PREFIX) ? e.id.slice(PREFIX.length) : e.id,
        title: e.name,
        group: e.prompt?.group ?? '',
        source: e.prompt?.source ?? '',
        description: e.description,
        text: e.prompt?.text ?? '',
    };
}

export function createPromptsFacade(rpc: Client<typeof ExtensionService>): PromptsFacade {
    return {
        async getPrompts() {
            const res = await rpc.listExtensions({ kinds: [ExtensionKind.PROMPT] });
            return Object.fromEntries(res.extensions.map(e => { const r = promptRecord(e); return [r.id, r]; }));
        },
    };
}
