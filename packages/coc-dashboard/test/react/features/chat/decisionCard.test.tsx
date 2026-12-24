/**
 * Decision cards in a chat: a finished request_decision call is a card with
 * options and the recommended one marked; a tap answers it and the card
 * collapses to the choice; a withdrawn card greys out to "Closed".
 */

import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
    closedDecisionFromToolCall,
    DecisionCard,
    decisionFromToolCall,
    DecisionHostProvider,
    settledFromStored,
    settledFromTurns,
} from '../../../../src/react/features/chat/conversation/tool-calls/DecisionCard';
import { threadState } from '../../../../src/react/features/projects-shell/projectsModel';
import { sandboxChatState } from '../../../../src/react/features/projects-shell/ProjectView';

const call = {
    toolName: 'request_decision', status: 'completed',
    args: { question: 'Ship tonight?', options: [{ label: 'Ship now', consequence: 'Runs at 9 PM.' }, { label: 'Wait', consequence: 'Runs tomorrow.' }], recommended: 1, reason: 'Fewer users online.' },
    result: JSON.stringify({ decision_id: 'dec_1', posted: true }),
};

describe('decisionFromToolCall', () => {
    it('reads a posted card and keeps running or failed calls as tool cards', () => {
        expect(decisionFromToolCall(call)).toEqual({
            id: 'dec_1', question: 'Ship tonight?', recommended: 1, reason: 'Fewer users online.',
            options: [{ label: 'Ship now', consequence: 'Runs at 9 PM.' }, { label: 'Wait', consequence: 'Runs tomorrow.' }],
        });
        expect(decisionFromToolCall({ ...call, status: 'running' })).toBeNull();
        expect(decisionFromToolCall({ ...call, result: { error: 'bad' } })).toBeNull();
        expect(decisionFromToolCall({ ...call, toolName: 'mcp__coc__request_decision' })?.id).toBe('dec_1');
    });

    it('reads the card of proposed linked pull requests from the result', () => {
        const options = [{ label: 'Start', consequence: '1. Schema\n2. Screen (builds on 1)' }, { label: "Don't start", consequence: 'Nothing is changed.' }];
        const proposed = { toolName: 'mcp__coc__propose_linked_pull_requests', status: 'completed', args: { title: 'Export', parts: [] } };
        const result = { decision_id: 'dec_3', question: 'Build "Export"?', options, recommended: 0 };
        expect(decisionFromToolCall({ ...proposed, result })).toEqual({ id: 'dec_3', question: 'Build "Export"?', options, recommended: 0 });
        expect(decisionFromToolCall({ ...proposed, result: { error: 'Two parts have the id' } })).toBeNull();
    });

    it('reads close_decision results, stored decisions and turns', () => {
        const closed = { toolName: 'close_decision', status: 'completed', args: { decision_id: 'dec_1' }, result: { decision_id: 'dec_1', state: 'closed' } };
        const answered = { toolName: 'close_decision', status: 'completed', args: { decision_id: 'dec_2', chose: 0 }, result: { decision_id: 'dec_2', state: 'answered', chose: 'A' } };
        expect(closedDecisionFromToolCall(closed)).toEqual({ id: 'dec_1', settled: { state: 'closed' } });
        expect(settledFromTurns([{ toolCalls: [closed] }, { timeline: [{ toolCall: answered }] }])).toEqual({
            dec_1: { state: 'closed' }, dec_2: { state: 'answered', chosen: 0 },
        });
        expect(settledFromStored([{ id: 'dec_3', state: 'answered', chosen: 1 }, { id: 'dec_4', state: 'open' }])).toEqual({ dec_3: { state: 'answered', chosen: 1 } });
    });
});

describe('DecisionCard', () => {
    const decision = decisionFromToolCall(call)!;

    it('shows the options with Recommended and answers on a tap, then collapses', async () => {
        const answer = vi.fn(async () => undefined);
        render(<DecisionHostProvider value={{ settled: {}, answer }}><DecisionCard decision={decision} /></DecisionHostProvider>);
        expect(screen.getByTestId('decision-card').dataset.state).toBe('open');
        expect(screen.getByTestId('decision-option-1').textContent).toContain('Recommended');
        await act(async () => { fireEvent.click(screen.getByTestId('decision-option-0')); });
        expect(answer).toHaveBeenCalledWith('dec_1', 0, 'Ship now');
        expect(screen.getByTestId('decision-card').dataset.state).toBe('answered');
        expect(screen.getByTestId('decision-card-outcome').textContent).toContain('Ship now');
    });

    it('greys a withdrawn card out to Closed with no options', () => {
        render(<DecisionHostProvider value={{ settled: { dec_1: { state: 'closed' } } }}><DecisionCard decision={decision} /></DecisionHostProvider>);
        expect(screen.getByTestId('decision-card').dataset.state).toBe('closed');
        expect(screen.getByTestId('decision-card-outcome').textContent).toBe('Closed');
        expect(screen.queryByTestId('decision-option-0')).toBeNull();
    });
});

describe('open decisions make a thread wait on the user', () => {
    it('in project folders and sandboxes, even with no turn running', () => {
        expect(threadState({ id: 'a', status: 'completed', openDecisionCount: 1 })).toBe('needs-you');
        expect(threadState({ id: 'a', status: 'cancelled', openDecisionCount: 1 })).toBe('cancelled');
        expect(sandboxChatState('completed', undefined, 1)).toBe('needs-you');
        expect(sandboxChatState('completed', 1)).toBe('needs-you');
        expect(sandboxChatState('cancelled', 1)).toBe('cancelled');
    });
});
