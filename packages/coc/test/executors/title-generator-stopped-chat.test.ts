/**
 * A chat the user stops before the first reply has no assistant text. It must
 * still get a title from the user's own text, never from the hidden
 * `<chat-style>` block, and without duplicate jobs or overwriting a title.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ConversationTurn } from '@plusplusoneplusplus/forge';
import { TitleGenerationService, TITLE_GENERATION_MODEL } from '../../src/server/executors/title-generator';

const STYLE_BLOCK = '<chat-style>\nSelected style: Direct.\nLead with the answer or action.\n</chat-style>';

function userTurn(content: string): ConversationTurn {
    return { role: 'user', content, timestamp: new Date(), turnIndex: 0 } as ConversationTurn;
}

function assistantTurn(content: string): ConversationTurn {
    return { role: 'assistant', content, timestamp: new Date(), turnIndex: 1 } as ConversationTurn;
}

describe('TitleGenerationService for stopped chats', () => {
    let processes: Map<string, Record<string, unknown>>;
    let store: { getProcess: ReturnType<typeof vi.fn>; updateProcess: ReturnType<typeof vi.fn> };
    let transform: ReturnType<typeof vi.fn>;
    let queueManager: { updateTask: ReturnType<typeof vi.fn> };

    function service() {
        return new TitleGenerationService({
            store: store as any,
            aiService: { transform } as any,
            queueManager: queueManager as any,
        });
    }

    async function settle() {
        for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
    }

    beforeEach(() => {
        processes = new Map([['queue_t1', { id: 'queue_t1' }]]);
        store = {
            getProcess: vi.fn(async (id: string) => processes.get(id)),
            updateProcess: vi.fn(async (id: string, updates: Record<string, unknown>) => {
                processes.set(id, { ...processes.get(id), ...updates });
            }),
        };
        transform = vi.fn(async () => ({ success: true, text: 'Fix stopped chat titles', effectiveModel: TITLE_GENERATION_MODEL }));
        queueManager = { updateTask: vi.fn() };
    });

    it('titles a chat stopped before any reply from the visible user text', async () => {
        service().generateIfNeeded('queue_t1', [userTurn(`${STYLE_BLOCK}\n\nWhy do stopped chats lose their title?`)]);
        await settle();

        expect(transform).toHaveBeenCalledTimes(1);
        const [prompt] = transform.mock.calls[0] as [string];
        expect(prompt).toContain('Why do stopped chats lose their title?');
        expect(prompt).not.toContain('chat-style');
        expect(prompt).not.toContain('Selected style');
        expect(prompt).not.toContain('Assistant:');
        expect(processes.get('queue_t1')?.title).toBe('Fix stopped chat titles');
        expect(queueManager.updateTask).toHaveBeenCalledWith('t1', { displayName: 'Fix stopped chat titles' });
    });

    it('treats a whitespace-only partial reply as no reply', async () => {
        service().generateIfNeeded('queue_t1', [userTurn('Explain the cache'), assistantTurn('   ')]);
        await settle();

        const [prompt] = transform.mock.calls[0] as [string];
        expect(prompt).not.toContain('Assistant:');
    });

    it('still uses the partial reply when the stopped turn has one', async () => {
        service().generateIfNeeded('queue_t1', [userTurn('Explain the cache'), assistantTurn('The cache keeps reads')]);
        await settle();

        const [prompt] = transform.mock.calls[0] as [string];
        expect(prompt).toContain('Assistant: "The cache keeps reads"');
    });

    it('does nothing when the prompt has no visible text', async () => {
        service().generateIfNeeded('queue_t1', [userTurn(STYLE_BLOCK)]);
        service().generateIfNeeded('queue_t1', [userTurn('   ')]);
        service().generateIfNeeded('queue_t1', []);
        await settle();

        expect(transform).not.toHaveBeenCalled();
        expect(store.updateProcess).not.toHaveBeenCalled();
    });

    it('starts one job when stop and completion both ask for a title', async () => {
        const svc = service();
        const turns = [userTurn('Explain the cache')];
        svc.generateIfNeeded('queue_t1', turns);
        svc.generateIfNeeded('queue_t1', turns);
        await settle();

        expect(transform).toHaveBeenCalledTimes(1);
    });

    it('keeps an existing title and shows the custom title', async () => {
        processes.set('queue_t1', { id: 'queue_t1', title: 'Old title', customTitle: 'My name' });
        service().generateIfNeeded('queue_t1', [userTurn('Explain the cache')]);
        await settle();

        expect(transform).not.toHaveBeenCalled();
        expect(processes.get('queue_t1')?.title).toBe('Old title');
        expect(queueManager.updateTask).toHaveBeenCalledWith('t1', { displayName: 'My name' });
    });

    it('keeps a custom title visible when it generates the first title', async () => {
        processes.set('queue_t1', { id: 'queue_t1', customTitle: 'My name' });
        service().generateIfNeeded('queue_t1', [userTurn('Explain the cache')]);
        await settle();

        expect(processes.get('queue_t1')?.customTitle).toBe('My name');
        expect(queueManager.updateTask).toHaveBeenLastCalledWith('t1', { displayName: 'My name' });
    });
});
