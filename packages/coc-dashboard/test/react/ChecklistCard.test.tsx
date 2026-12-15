/**
 * The AI's progress checklist (`update_checklist` tool): the latest list read
 * from the transcript, and the card that shows it.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { checklistFromCall, isChecklistToolName, latestChecklist } from '../../src/react/features/chat/conversation/checklist';
import { ChecklistCard, visibleSteps } from '../../src/react/features/chat/conversation/ChecklistCard';
import type { ClientConversationTurn, ClientToolCall } from '../../src/react/types/dashboard';

const call = (args: unknown, overrides: Partial<ClientToolCall> = {}): ClientToolCall => ({
    id: `c-${JSON.stringify(args).length}`, toolName: 'update_checklist', args, status: 'completed', ...overrides,
});
const reply = (calls: ClientToolCall[]): ClientConversationTurn => ({
    role: 'assistant', content: 'Working.',
    timeline: calls.map(toolCall => ({ type: 'tool-complete' as const, timestamp: '', toolCall })),
});
const user: ClientConversationTurn = { role: 'user', content: 'Fix it', timeline: [] };
const steps = (...statuses: Array<'done' | 'in_progress' | 'pending'>) => statuses.map((status, i) => ({ text: `Step ${i + 1}`, status }));

describe('checklist model', () => {
    it('matches the bare and MCP-bridged tool names', () => {
        expect(isChecklistToolName('update_checklist')).toBe(true);
        expect(isChecklistToolName('mcp__coc_llm_tools__update_checklist')).toBe(true);
        expect(isChecklistToolName('checklist')).toBe(false);
    });

    it('reads a completed call, parsing string args and dropping bad steps', () => {
        expect(checklistFromCall(call('{"title":" Fix ","steps":[{"text":"A","status":"done"},{"text":"","status":"done"},{"text":"B","status":"later"}]}')))
            .toEqual({ title: 'Fix', steps: [{ text: 'A', status: 'done' }] });
        expect(checklistFromCall(call({ steps: steps('done') }, { status: 'failed' }))).toBeNull();
        expect(checklistFromCall(call({ steps: [] }))).toBeNull();
        // Stored transcripts carry the tool's name as `name`.
        const stored = { id: 's', name: 'update_checklist', args: { steps: steps('done') }, status: 'completed' } as unknown as ClientToolCall;
        expect(checklistFromCall(stored)?.steps).toHaveLength(1);
    });

    it('takes the latest list across the transcript', () => {
        const turns = [user, reply([call({ steps: steps('in_progress', 'pending') })]), user, reply([call({ steps: steps('done', 'in_progress') }), call({ steps: steps('done', 'done') }, { status: 'failed' })])];
        expect(latestChecklist(turns)?.steps.map(s => s.status)).toEqual(['done', 'in_progress']);
        expect(latestChecklist([user, reply([])])).toBeNull();
    });

    it('drops a finished list once a later reply starts without one', () => {
        const done = reply([call({ title: 'Fix', steps: steps('done', 'done') })]);
        expect(latestChecklist([user, done])?.steps).toHaveLength(2);
        expect(latestChecklist([user, done, user, reply([])])).toBeNull();
        expect(latestChecklist([user, done, user, { ...reply([]), content: 'Newer answer.' }, user, { role: 'assistant', content: '', timeline: [] }])).toBeNull();
        // A newer reply that keeps its own list owns it.
        expect(latestChecklist([user, done, user, reply([call({ steps: steps('in_progress') })])])?.steps).toHaveLength(1);
    });

    it('keeps an unfinished list across later replies', () => {
        const open = reply([call({ steps: steps('done', 'in_progress') })]);
        expect(latestChecklist([user, open, user, reply([])])?.steps.map(s => s.status)).toEqual(['done', 'in_progress']);
    });
});

describe('provider todo lists', () => {
    const named = (toolName: string, args: unknown, overrides: Partial<ClientToolCall> = {}): ClientToolCall =>
        ({ id: `${toolName}-${JSON.stringify(args)}`, toolName, args, status: 'completed', ...overrides });

    it('hides every todo tool from the tool rows', () => {
        for (const name of ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'todo_list', 'update_todos']) expect(isChecklistToolName(name)).toBe(true);
        expect(isChecklistToolName('task')).toBe(false);
    });

    it('reads Claude TodoWrite, showing the current step in its active form', () => {
        const list = checklistFromCall(named('TodoWrite', { todos: [
            { content: 'Find the cause', activeForm: 'Finding the cause', status: 'completed' },
            { content: 'Fix it', activeForm: 'Fixing it', status: 'in_progress' },
            { content: 'Open the PR', activeForm: 'Opening the PR', status: 'pending' },
        ] }));
        expect(list).toEqual({ steps: [{ text: 'Find the cause', status: 'done' }, { text: 'Fixing it', status: 'in_progress' }, { text: 'Open the PR', status: 'pending' }] });
    });

    it('folds Claude TaskCreate and TaskUpdate calls in order', () => {
        const turns = [user, reply([
            named('TaskCreate', { subject: 'Find the cause', activeForm: 'Finding the cause' }, { result: 'Task #1 created successfully: Find the cause' }),
            named('TaskCreate', { subject: 'Fix it' }, { result: 'Task #2 created successfully: Fix it' }),
            named('TaskUpdate', { taskId: '1', status: 'in_progress' }),
        ]), user, reply([
            named('TaskUpdate', { taskId: '1', status: 'completed' }),
            named('TaskUpdate', { taskId: '2', status: 'in_progress' }),
            named('TaskCreate', { subject: 'Scratch' }, { result: '{"task":{"id":"3","subject":"Scratch"}}' }),
            named('TaskUpdate', { taskId: '3', status: 'deleted' }),
        ])];
        expect(latestChecklist(turns)?.steps).toEqual([{ text: 'Find the cause', status: 'done' }, { text: 'Fix it', status: 'in_progress' }]);
        expect(latestChecklist(turns.slice(0, 2))?.steps[0]).toEqual({ text: 'Finding the cause', status: 'in_progress' });
    });

    it('reads Codex todo_list, the first open item being the current one', () => {
        expect(checklistFromCall(named('todo_list', { items: [{ text: 'A', completed: true }, { text: 'B', completed: false }, { text: 'C', completed: false }] }))?.steps.map(s => s.status))
            .toEqual(['done', 'in_progress', 'pending']);
    });

    it('reads Copilot SQL todos, blocked ones as not started', () => {
        expect(checklistFromCall(named('update_todos', { todos: [{ id: 'a', title: 'A', status: 'done' }, { id: 'b', title: 'B', status: 'in_progress' }, { id: 'c', title: 'C', status: 'blocked' }] }))?.steps)
            .toEqual([{ text: 'A', status: 'done' }, { text: 'B', status: 'in_progress' }, { text: 'C', status: 'pending' }]);
    });

    it('keeps Copilot todos whose finished timeline row has no arguments', () => {
        const todos = [{ id: 'a', title: 'A', status: 'done' }, { id: 'b', title: 'B', status: 'in_progress' }];
        const started = { id: 't1', name: 'update_todos', args: { todos }, status: 'running' };
        const turns = [user, { role: 'assistant', timeline: [{ toolCall: started }, { toolCall: { ...started, args: {}, status: 'completed' } }] }];
        expect(latestChecklist(turns as never)?.steps).toEqual([{ text: 'A', status: 'done' }, { text: 'B', status: 'in_progress' }]);
    });

    it('lets the latest writer win between update_checklist and a provider list', () => {
        const turns = [user, reply([call({ title: 'Plan', steps: steps('in_progress') }), named('todo_list', { items: [{ text: 'X', completed: false }] })])];
        expect(latestChecklist(turns)).toEqual({ steps: [{ text: 'X', status: 'in_progress' }] });
    });
});

describe('ChecklistCard', () => {
    it('shows the title, progress and each step with its status', () => {
        render(<ChecklistCard checklist={{ title: 'Fix export', steps: steps('done', 'in_progress', 'pending') }} />);
        expect(screen.getByText('Fix export')).toBeTruthy();
        expect(screen.getByTestId('chat-checklist-count').textContent).toBe('1 of 3 done');
        expect(screen.getAllByTestId('chat-checklist-step').map(el => el.getAttribute('data-status'))).toEqual(['done', 'in_progress', 'pending']);
        expect(screen.queryByTestId('chat-checklist-toggle')).toBeNull();
    });

    it('shows only the steps when the list has no title', () => {
        render(<ChecklistCard checklist={{ steps: steps('done', 'in_progress') }} />);
        expect(screen.queryByTestId('chat-checklist-count')).toBeNull();
        expect(screen.queryByText('Progress')).toBeNull();
        expect(screen.getAllByTestId('chat-checklist-step')).toHaveLength(2);
    });

    it('folds a long list around the current step behind Show N more', () => {
        render(<ChecklistCard checklist={{ steps: steps('done', 'done', 'done', 'in_progress', 'pending', 'pending', 'pending', 'pending') }} />);
        expect(screen.getAllByTestId('chat-checklist-step').map(el => el.textContent)).toEqual(['Done: Step 3', 'In progress: Step 4', 'Not started: Step 5', 'Not started: Step 6', 'Not started: Step 7']);
        fireEvent.click(screen.getByText('Show 3 more'));
        expect(screen.getAllByTestId('chat-checklist-step')).toHaveLength(8);
        fireEvent.click(screen.getByText('Show less'));
        expect(screen.getAllByTestId('chat-checklist-step')).toHaveLength(5);
    });

    it('shows the last steps once everything is done', () => {
        expect(visibleSteps(steps('done', 'done', 'done', 'done', 'done', 'done', 'done')).map(s => s.text)).toEqual(['Step 3', 'Step 4', 'Step 5', 'Step 6', 'Step 7']);
        expect(visibleSteps(steps('in_progress', 'pending', 'pending', 'pending', 'pending', 'pending')).map(s => s.text)[0]).toBe('Step 1');
    });
});
