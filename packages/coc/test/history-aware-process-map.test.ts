import { describe, expect, it } from 'vitest';
import type { AIProcess, ConversationTurn } from '@plusplusoneplusplus/forge';
import { HistoryAwareProcessMap } from './helpers/history-aware-process-map';

function processFixture(count: number): AIProcess {
    return {
        id: 'history', type: 'ai', status: 'completed', promptPreview: 'prompt',
        fullPrompt: 'prompt', startTime: new Date('2026-01-01'),
        metadata: { type: 'ai', workspaceId: 'ws-a' },
        conversationTurns: Array.from({ length: count }, (_, turnIndex): ConversationTurn => ({
            turnIndex, role: turnIndex % 2 ? 'assistant' : 'user',
            content: `turn ${turnIndex}`, timestamp: new Date('2026-01-01'),
        })),
    };
}

describe('HistoryAwareProcessMap', () => {
    it('in-memory revision tracking preserves shapes and detects history replacement', () => {
        const processes = new HistoryAwareProcessMap();
        processes.set('history', processFixture(4));
        processes.set('history', processFixture(2));
        expect(processes.getProcessHistory('history')!.page.historyRevision).toBe(1);
        expect(processes.get('history')).not.toHaveProperty('historyRevision');
        expect(processes.getProcessHistory('history', 'ws-b')).toBeUndefined();
    });
});
