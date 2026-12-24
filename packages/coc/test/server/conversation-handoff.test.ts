/**
 * The context handoff (AC-05) runs natively in coc-native
 * (`executor-decisions.ts`); its golden pins cutoffs, budgets and markers.
 */

import { describe, it, expect } from 'vitest';
import type { ConversationTurn } from '@plusplusoneplusplus/forge';
import { buildConversationHandoff } from '@plusplusoneplusplus/coc-native';

function turn(turnIndex: number, role: 'user' | 'assistant', content: string, overrides: Partial<ConversationTurn> = {}): ConversationTurn {
    return {
        role,
        content,
        timestamp: new Date(1700000000000 + turnIndex * 1000),
        turnIndex,
        timeline: [],
        ...overrides,
    };
}

describe('buildConversationHandoff — filtering', () => {
    it('never quotes tool calls or tool telemetry', () => {
        const turns: ConversationTurn[] = [
            turn(0, 'user', 'run the build'),
            turn(1, 'assistant', 'done', {
                toolCalls: [{ id: 't1', name: 'bash', arguments: { command: 'npm run build' }, status: 'completed' } as never],
                timeline: [{ type: 'tool-start', timestamp: new Date(), content: 'secret tool telemetry' } as never],
            }),
        ];

        const handoff = buildConversationHandoff({ turns, cutoffTurnIndex: 2, targetProvider: 'codex' })!;

        expect(handoff).not.toContain('npm run build');
        expect(handoff).not.toContain('secret tool telemetry');
    });
});
