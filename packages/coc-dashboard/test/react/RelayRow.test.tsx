/**
 * Messages between chats (orchestrator ↔ threads) render as quiet, collapsible
 * "Sent to / From / Result from" rows, never as user bubbles or tool cards.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SENTINEL_JOB_REVIEW_PREFIX, THREAD_RESULT_INSTRUCTIONS, THREAD_RESULT_PREFIX, THREAD_RESULTS_INSTRUCTIONS } from '@plusplusoneplusplus/coc-shared/coc';
import {
    isRelayToolName,
    parseDelegatedResultJson,
    relayItemFromToolCall,
    relayItemsFromToolCalls,
    relayItemFromTurn,
    relayItemsFromTurn,
    relayPreview,
    steeredThreadResults,
} from '../../src/react/features/chat/conversation/relayMessages';
import { RelayRow } from '../../src/react/features/chat/conversation/RelayRow';
import { RelayThreadProvider, type RelayThreadHost } from '../../src/react/features/chat/conversation/relayThreadContext';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import { filterWhisperChunks } from '../../src/react/features/chat/conversation/tool-calls/toolGroupUtils';
import { turnFromProto, turnToProto } from '@plusplusoneplusplus/coc-api';

afterEach(cleanup);

const review = (json: string) => `Rules for the reviewer.\n\n${SENTINEL_JOB_REVIEW_PREFIX}\n${json}`;

describe('relay model', () => {
    const failedSend = {
        id: 'failed', toolName: 'send_message', status: 'completed',
        args: { thread: 'rc1', content: 'This should be a code change', attachments: ['img_1'] },
        result: { error: 'The sandbox chat is preparing. No follow-up was sent.', dispatchState: 'not-started' },
    };
    const retry = {
        id: 'retry', toolName: 'send_message', status: 'completed',
        args: { ...failedSend.args },
        result: { thread: 'queue_chat', threadId: 'rc1', turnIndex: 2, delivery: 'steered' },
    };

    it('marks a confirmed retry and preserves the earlier failure for inspection', () => {
        const items = relayItemsFromToolCalls([failedSend, retry]);
        expect(items.get('failed')).toMatchObject({ retried: true, error: failedSend.result.error });
        expect(items.get('retry')?.retried).toBeUndefined();
        render(<RelayRow items={[items.get('failed')!]} defaultOpen />);
        expect(screen.getByTestId('relay-row-summary').textContent).toContain('Sent on retry to');
        expect(screen.queryByTestId('relay-row-error')).toBeNull();
        expect(document.querySelector('[data-mark]')?.getAttribute('data-mark')).toBe('sent');
        expect(screen.getByTestId('relay-item').textContent).toContain(`Earlier attempt: ${failedSend.result.error}`);
    });

    it.each([
        { ...retry, status: 'running' },
        { ...retry, result: { error: 'Still preparing' } },
        { ...retry, args: { ...retry.args, thread: 'rc2' }, result: { thread: 'other', turnIndex: 2 } },
        { ...retry, args: { ...retry.args, content: 'A different change' } },
        { ...retry, args: { ...retry.args, attachments: ['img_2'] } },
        { ...retry, args: { ...retry.args, mode: 'ask' } },
        { ...retry, args: { ...retry.args, workspaceId: 'another-owner' } },
        { ...retry, result: { threadId: 'rc1', state: 'preparing' } },
    ])('keeps an unresolved or different send failed: %j', later => {
        expect(relayItemsFromToolCalls([failedSend, later]).get('failed')?.retried).toBeUndefined();
    });

    it('requires a later confirmed send and never reconciles an uncertain dispatch', () => {
        expect(relayItemsFromToolCalls([retry, failedSend]).get('failed')?.retried).toBeUndefined();
        expect(relayItemsFromToolCalls([{ ...failedSend, result: { ...failedSend.result, dispatchState: 'uncertain' } }, retry])
            .get('failed')?.retried).toBeUndefined();
        expect(relayItemsFromToolCalls([failedSend, { ...retry, args: { ...retry.args, thread: 'queue_chat' } }])
            .get('failed')?.retried).toBe(true);
    });

    it('recognises send_message, cancel_thread and the legacy tool, MCP-qualified too', () => {
        expect(isRelayToolName('send_message')).toBe(true);
        expect(isRelayToolName('mcp__coc_llm_tools__send_message')).toBe(true);
        expect(isRelayToolName('cancel_thread')).toBe(true);
        expect(isRelayToolName('send_to_conversation')).toBe(true);
        expect(isRelayToolName('bash')).toBe(false);
    });

    it('reads a send_message call: target title, orchestrator flag, text and link', () => {
        const item = relayItemFromToolCall({
            id: 't1', toolName: 'send_message', status: 'completed',
            args: { thread: 'queue_o', content: 'PR is merged.' },
            result: JSON.stringify({ thread: 'queue_o', openLink: '#chat-references/s/w/queue_o', title: 'Orchestrator', orchestrator: true }),
        });
        expect(item).toEqual({ key: 't1', kind: 'sent', content: 'PR is merged.',
            target: { orchestrator: true, title: 'Orchestrator', href: '#chat-references/s/w/queue_o', chatId: 'queue_o' } });
    });

    it('names a new thread by its requested title, and reports failures', () => {
        const item = relayItemFromToolCall({ id: 't2', toolName: 'send_message', status: 'failed',
            args: { title: 'Fix Safari export', content: 'Go' }, result: JSON.stringify({ error: 'No slot' }) });
        expect(item?.target.title).toBe('Fix Safari export');
        expect(item?.error).toBe('No slot');
        expect(relayItemFromToolCall({ toolName: 'cancel_thread', args: { thread: 'x' } })?.kind).toBe('stopped');
        expect(relayItemFromToolCall({ toolName: 'bash' })).toBeNull();
        expect(relayItemFromToolCall({ toolName: 'send_message', status: 'failed', approvalOutcome: 'deny' })).toBeNull();
    });

    it('reads a turn another chat posted, and leaves typed turns alone', () => {
        const item = relayItemFromTurn({ role: 'user', content: 'Yes, open it now.', turnIndex: 4,
            turnSource: { source: 'chat', chatId: 'queue_o', workspaceId: 'ws1', title: 'Orchestrator', role: 'orchestrator' } });
        expect(item).toMatchObject({ kind: 'from', content: 'Yes, open it now.',
            target: { orchestrator: true, href: '#repos/ws1/chats/queue_o' } });
        expect(relayItemFromTurn({ role: 'user', content: 'hi' })).toBeNull();
        expect(relayItemFromTurn({ role: 'user', content: 'tick', turnSource: { source: 'cron' } })).toBeNull();
        expect(relayItemFromTurn({ role: 'assistant', content: 'x', turnSource: { source: 'chat', chatId: 'a' } })).toBeNull();
    });

    it('drops the mode, style and skills blocks the server put ahead of a relayed message', () => {
        const content = '<coc-chat-mode>\nThis chat has been switched to autopilot mode.\n</coc-chat-mode>\n\n'
            + '<chat-style>\nDirect\n</chat-style>\nFix the preview path.';
        const item = relayItemFromTurn({ role: 'user', content, turnIndex: 2,
            turnSource: { source: 'chat', chatId: 'o', role: 'orchestrator' } });
        expect(item?.content).toBe('Fix the preview path.');
        expect(relayItemFromTurn({ role: 'user', content: '<chat-style>\nDirect\n</chat-style>\n',
            turnSource: { source: 'chat', chatId: 'o' } })?.content).toBeUndefined();
    });

    it('previews a message as its first line of plain text', () => {
        expect(relayPreview('## Plan\n\nDo it')).toBe('Plan');
        expect(relayPreview('\n- **Fix** the [link](http://x) `now`')).toBe('Fix the link now');
        expect(relayPreview('x'.repeat(300))).toHaveLength(160);
        expect(relayPreview('---\n')).toBeUndefined();
        expect(relayPreview(undefined)).toBeUndefined();
    });

    it('reads a delegated result: title, summary, outcome and thread link', () => {
        const parsed = parseDelegatedResultJson(review(JSON.stringify({
            title: 'Fix Safari export', outcome: 'failed', summary: 'Tests failed.',
            child: { workspaceId: 'ws2', processId: 'queue_c' } })));
        expect(parsed).toEqual({ title: 'Fix Safari export', summary: 'Tests failed.', outcome: 'failed', href: '#repos/ws2/chats/queue_c' });
        expect(parseDelegatedResultJson(review('{not json'))).toEqual({ title: null });
        expect(parseDelegatedResultJson('ordinary')).toBeNull();
        const item = relayItemFromTurn({ role: 'user', content: review(JSON.stringify({ title: 'T', outcome: 'failed' })) });
        expect(item).toMatchObject({ kind: 'result', error: 'Failed', target: { title: 'T' } });
    });

    it('reads a project thread result: title, outcome, failure reason and the thread link from its links', () => {
        const content = `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify({
            title: 'Fix login', outcome: 'failed', summary: 'Partial work', reason: 'Usage limit reached',
            thread: { serverIdentity: 'remote-identity', workspaceId: 'sandbox-sb1', processId: 'queue_thread', threadId: 'rc1' },
            links: ['#chat-references/remote-identity/sandbox-sb1/queue_thread', 'https://github.com/acme/app/pull/12'],
        })}`;
        expect(parseDelegatedResultJson(content)).toEqual({
            title: 'Fix login', summary: 'Usage limit reached', outcome: 'failed', href: '#chat-references/remote-identity/sandbox-sb1/queue_thread',
            serverIdentity: 'remote-identity', chatId: 'queue_thread', threadId: 'rc1',
        });
        expect(relayItemFromTurn({ role: 'user', content, turnIndex: 3 })).toMatchObject({
            kind: 'result', target: { orchestrator: false, title: 'Fix login', href: '#chat-references/remote-identity/sandbox-sb1/queue_thread', chatId: 'queue_thread', threadId: 'rc1' },
            content: 'Usage limit reached', error: 'Failed', fileServerIdentity: 'remote-identity',
        });
        // A completed run shows its summary; a thread on a server of unknown identity has no link to guess.
        const done = `${THREAD_RESULT_PREFIX}\n${JSON.stringify({ title: 'T', outcome: 'completed', summary: 'Opened PR #12', links: ['https://github.com/acme/app/pull/12'] })}`;
        expect(parseDelegatedResultJson(done)).toEqual({ title: 'T', summary: 'Opened PR #12', outcome: 'completed' });
    });

    it('shows a thread\'s pull request event (outcome running) as a plain result with its PR, not an error', () => {
        const content = `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify({
            title: 'Fix login', outcome: 'running', initial: false, summary: 'Opened pull request app#12: https://github.com/acme/app/pull/12',
            pullRequests: [{ name: 'app', url: 'https://github.com/acme/app/pull/12', state: 'open' }], links: [],
        })}`;
        const item = relayItemFromTurn({ role: 'user', content, turnIndex: 2 })!;
        expect(item).toMatchObject({ kind: 'result', content: 'Opened pull request app#12: https://github.com/acme/app/pull/12', pullRequest: 'PR 12 open' });
        expect(item).not.toHaveProperty('error');
        expect(item).not.toHaveProperty('waiting');
    });

    it('marks a thread result body with its thread server so file links route there', () => {
        const content = `${THREAD_RESULT_PREFIX}\n${JSON.stringify({
            title: 'Cleanup', outcome: 'completed',
            summary: 'Report: [cleanup](/home/u/.coc/repos/group-coc/files/reports/cleanup.md)',
            thread: { serverIdentity: 'id-arm', workspaceId: 'sandbox-sb1', threadId: 'rc1' }, links: [],
        })}`;
        const item = relayItemFromTurn({ role: 'user', content, turnIndex: 1 })!;
        const { container } = render(<RelayRow items={[item]} wsId="group-coc" defaultOpen />);
        const body = container.querySelector('[data-file-link-server]');
        expect(body?.getAttribute('data-file-link-server')).toBe('id-arm');
        expect(body?.textContent).toContain('cleanup');
    });

    it('keeps relay calls out of the whisper summary', () => {
        const toolById = new Map([
            ['a', { toolName: 'bash', status: 'completed' }],
            ['b', { toolName: 'send_message', status: 'completed' }],
        ]);
        const out = filterWhisperChunks([
            { kind: 'tool', key: 'a', toolId: 'a' },
            { kind: 'tool', key: 'b', toolId: 'b' },
            { kind: 'content', key: 'c', html: '<p>Done</p>' },
        ] as any, toolById as any);
        expect(out.some((c: any) => c.kind === 'tool' && c.toolId === 'b')).toBe(true);
        expect(out.some((c: any) => c.kind === 'tool' && c.toolId === 'a')).toBe(false);
    });
});

describe('RelayRow', () => {
    const items = [
        { key: '1', kind: 'sent' as const, target: { orchestrator: true }, content: 'PR 1356 is merged.' },
        { key: '2', kind: 'sent' as const, target: { orchestrator: false, title: 'Fix Safari export', href: '#repos/w/chats/c' }, content: 'Rebase on main.' },
        { key: '3', kind: 'from' as const, target: { orchestrator: true }, content: 'Yes, open it now.' },
    ];

    it('folds the messages into one collapsed summary line', () => {
        render(<RelayRow items={items} />);
        expect(screen.getByTestId('relay-row-summary').textContent)
            .toBe('Sent to orchestrator, sent to Fix Safari export, from orchestrator');
        expect(screen.queryByTestId('relay-row-items')).toBeNull();
        expect(screen.getByTestId('relay-row-summary').getAttribute('aria-expanded')).toBe('false');
    });

    it('expands to each message with its label, text and View link', () => {
        render(<RelayRow items={items} />);
        fireEvent.click(screen.getByTestId('relay-row-summary'));
        const rows = screen.getAllByTestId('relay-item');
        expect(rows).toHaveLength(3);
        expect(rows[0].textContent).toContain('Sent to orchestrator');
        expect(rows[0].textContent).toContain('PR 1356 is merged.');
        expect(rows[1].textContent).toContain('Sent to Fix Safari export');
        expect(rows[2].textContent).toContain('From orchestrator');
        const links = screen.getAllByTestId('relay-view-link');
        expect(links).toHaveLength(1);
        expect(links[0].getAttribute('href')).toBe('#repos/w/chats/c');
        expect(links[0].textContent).toBe('View thread');
    });

    it('shows a lone message with a one-line preview, and does not repeat its label when opened', () => {
        render(<RelayRow items={[items[2]]} />);
        expect(screen.getByTestId('relay-row-preview').textContent).toBe('· Yes, open it now.');
        fireEvent.click(screen.getByTestId('relay-row-summary'));
        expect(screen.queryByTestId('relay-row-preview')).toBeNull();
        expect(screen.queryByTestId('relay-item-label')).toBeNull();
        expect(screen.getByTestId('relay-row').textContent!.match(/From orchestrator/g)).toHaveLength(1);
        expect(screen.getByTestId('relay-item').textContent).toContain('Yes, open it now.');
    });

    it('lets a long thread title shrink with an ellipsis instead of being clipped to "Sent to …"', () => {
        render(<RelayRow items={[items[1]]} />);
        const chip = screen.getByTestId('relay-thread-chip');
        // The chip shrinks inside a flex label; an atomic inline chip in a truncating span vanished whole.
        expect(chip.className).toContain('min-w-0');
        expect(chip.parentElement!.className).toContain('inline-flex');
        expect(chip.parentElement!.parentElement!.className).toContain('flex');
    });

    it('hangs opened messages off a thin accent rail instead of boxing each one', () => {
        render(<RelayRow items={[items[0], items[2]]} defaultOpen />);
        expect(screen.getByTestId('relay-row-items').className).toContain('border-l-2');
        for (const item of screen.getAllByTestId('relay-item')) {
            expect(item.className).not.toContain('border');
            expect(item.className).not.toContain('rounded');
        }
    });

    it('opens a lone thread result by default with a done or failed dot; other messages start folded', () => {
        const result = { key: 'r', kind: 'result' as const, target: { orchestrator: false, title: 'Fix Safari export' }, content: 'Merged PR 12.' };
        const { unmount } = render(<RelayRow items={[result]} />);
        expect(screen.getByTestId('relay-row-summary').getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByTestId('relay-item').textContent).toContain('Merged PR 12.');
        expect(document.querySelector('[data-mark]')?.getAttribute('data-mark')).toBe('done');
        unmount();
        render(<RelayRow items={[{ ...result, error: 'Failed' }]} />);
        expect(document.querySelector('[data-mark]')?.getAttribute('data-mark')).toBe('failed');
        expect(screen.getByTestId('relay-row-error').textContent).toBe('· Failed');
        cleanup();
        render(<RelayRow items={[items[1]]} />);
        expect(screen.getByTestId('relay-row-summary').getAttribute('aria-expanded')).toBe('false');
        expect(document.querySelector('[data-mark]')?.getAttribute('data-mark')).toBe('sent');
    });

    it('clamps a long message and lets the user show all of it', () => {
        const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return 200; } });
        try {
            render(<RelayRow items={[items[0]]} defaultOpen />);
            const text = screen.getByTestId('relay-item-text');
            expect(text.className).toContain('line-clamp-4');
            fireEvent.click(screen.getByTestId('relay-show-more'));
            expect(text.className).not.toContain('line-clamp');
            expect(screen.getByTestId('relay-show-more').textContent).toBe('Show less');
        } finally {
            if (height) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', height);
        }
    });

    it('keeps a lone message\'s failure visible in its label, open or folded', () => {
        render(<RelayRow items={[{ ...items[0], error: 'No slot' }]} defaultOpen />);
        expect(screen.getByTestId('relay-row-error').textContent).toBe('· No slot');
        fireEvent.click(screen.getByTestId('relay-row-summary'));
        expect(screen.getByTestId('relay-row-error').textContent).toBe('· No slot');
    });
});

describe('ConversationTurnBubble with relay turns', () => {
    it('updates a rejected receipt when a later send in the reply is confirmed', () => {
        const args = { thread: 'rc1', content: 'This should be a code change' };
        const failed = { id: 'failed', toolName: 'send_message', args, status: 'completed',
            result: { error: 'The sandbox chat is preparing.', dispatchState: 'not-started' } };
        const retry = { id: 'retry', toolName: 'send_message', args, status: 'completed',
            result: { thread: 'queue_chat', threadId: 'rc1', turnIndex: 2 } };
        const timeline = [
            { type: 'tool-complete', timestamp: '2026-12-14T00:00:01Z', toolCall: failed },
            { type: 'content', timestamp: '2026-12-14T00:00:02Z', content: 'Trying again.' },
        ];
        const { rerender } = render(<ConversationTurnBubble turn={{ role: 'assistant', content: 'Trying again.', timeline }} />);
        expect(screen.getByTestId('relay-row-error').textContent).toContain('preparing');
        rerender(<ConversationTurnBubble turn={{ role: 'assistant', content: 'Trying again.', timeline: [
            ...timeline, { type: 'tool-complete', timestamp: '2026-12-14T00:00:03Z', toolCall: retry },
        ] }} />);
        expect(screen.queryByTestId('relay-row-error')).toBeNull();
        const summaries = screen.getAllByTestId('relay-row-summary');
        expect(summaries[0].textContent).toContain('Sent on retry to');
        fireEvent.click(summaries[0]);
        expect(screen.getAllByTestId('relay-item')[0].textContent).toContain('Earlier attempt: The sandbox chat is preparing.');
    });

    it('shows a message from another chat as a From row, not a user bubble', () => {
        render(<ConversationTurnBubble turn={{ role: 'user', content: 'Yes, open it now.', timeline: [],
            turnSource: { source: 'chat', chatId: 'queue_o', role: 'orchestrator' } } as any} />);
        expect(screen.getByTestId('relay-row-summary').textContent).toBe('From orchestrator· Yes, open it now.');
        expect(document.querySelector('.turn-bubble')).toBeNull();
    });

    it('shows a delegated result as a Result from row', () => {
        render(<ConversationTurnBubble turn={{ role: 'user', content: review('{"title":"Fix Safari export"}'), timeline: [] } as any} />);
        expect(screen.getByTestId('relay-row-summary').textContent).toBe('Result from Fix Safari export');
    });

    it('lets a reply that is only tool calls sit close to the next row', () => {
        const toolOnly = { role: 'assistant', content: '', timeline: [
            { type: 'tool-start', timestamp: '2026-12-14T00:00:00Z', toolCall: { id: 'a', toolName: 'bash', args: { command: 'ls' }, status: 'running' } },
            { type: 'tool-complete', timestamp: '2026-12-14T00:00:01Z', toolCall: { id: 'a', toolName: 'bash', args: { command: 'ls' }, status: 'completed', result: 'x' } },
        ] };
        const { unmount } = render(<ConversationTurnBubble turn={toolOnly as any} />);
        expect(document.querySelector('.turn-body')?.className).not.toContain('pb-6');
        unmount();
        render(<ConversationTurnBubble turn={{ ...toolOnly, content: 'Done.', timeline: [...toolOnly.timeline,
            { type: 'content', timestamp: '2026-12-14T00:00:02Z', content: 'Done.' }] } as any} />);
        expect(document.querySelector('.turn-body')?.className).toContain('pb-6');
    });

    it('leaves assistant turns alone', () => {
        render(<ConversationTurnBubble turn={{ role: 'assistant', content: review('{}'), timeline: [] } as any} />);
        expect(screen.queryByTestId('relay-row')).toBeNull();
    });
});

describe('thread results posted together', () => {
    const batch = (results: object[]) => `${THREAD_RESULTS_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify({
        title: 'Fix Safari export and Speed up chat list', summary: 'x', results })}`;
    const turn = {
        role: 'user', turnIndex: 7, timeline: [],
        content: batch([
            { title: 'Fix Safari export', outcome: 'completed', summary: 'Fixed the Blob download.', receipt: 'r1',
                links: ['#chat-references/s/w/q1', 'https://github.com/a/b/pull/1631'],
                pullRequests: [{ name: 'app', url: 'https://github.com/a/b/pull/1631', state: 'merged' }] },
            { title: 'Speed up chat list', outcome: 'failed', summary: 'partial', reason: 'Host unreachable.', receipt: 'r2',
                links: ['#chat-references/s/w/q2'] },
        ]),
    };

    it('reads one relay item per thread, with its outcome, link and pull request', () => {
        const items = relayItemsFromTurn(turn);
        expect(items).toEqual([
            expect.objectContaining({ key: 'turn-7-0', kind: 'result', content: 'Fixed the Blob download.', pullRequest: 'PR 1631 merged',
                target: { orchestrator: false, title: 'Fix Safari export', href: '#chat-references/s/w/q1' } }),
            expect.objectContaining({ key: 'turn-7-1', error: 'Failed', content: 'Host unreachable.',
                target: { orchestrator: false, title: 'Speed up chat list', href: '#chat-references/s/w/q2' } }),
        ]);
        // A single result and a typed turn keep their old shape.
        expect(relayItemsFromTurn({ role: 'user', content: 'hi' })).toEqual([]);
        expect(relayItemsFromTurn({ role: 'user', content: `${THREAD_RESULT_PREFIX}\n{"title":"One"}` })).toHaveLength(1);
    });

    it('shows a "Results from N threads" row whose chip lists the threads and opens each one', () => {
        render(<ConversationTurnBubble turn={turn as any} />);
        expect(document.querySelector('.turn-bubble')).toBeNull();
        const row = screen.getByTestId('thread-batch-row');
        expect(row.textContent).toContain('Results from');
        expect(row.querySelectorAll('[data-mark="done"]').length).toBe(1);
        expect(row.querySelectorAll('[data-mark="failed"]').length).toBe(1);
        fireEvent.click(screen.getByTestId('threads-chip'));
        const links = screen.getAllByTestId('threads-chip-item');
        expect(links.map(link => [link.textContent, link.getAttribute('href')])).toEqual([
            ['Fix Safari exportPR 1631 merged', '#chat-references/s/w/q1'],
            ['Speed up chat listFailed', '#chat-references/s/w/q2'],
        ]);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('threads-chip-menu')).toBeNull();
    });

    it('opens every result on the accent rail from the chevron', () => {
        render(<ConversationTurnBubble turn={turn as any} />);
        expect(screen.queryByTestId('relay-row-items')).toBeNull();
        fireEvent.click(screen.getByTestId('thread-batch-toggle'));
        expect(screen.queryByTestId('relay-row-summary')).toBeNull();
        expect(screen.getAllByTestId('relay-item')).toHaveLength(2);
        expect(screen.getAllByTestId('relay-view-link').map(link => link.getAttribute('href')))
            .toEqual(['#chat-references/s/w/q1', '#chat-references/s/w/q2']);
    });
});

describe('results steered into a reply', () => {
    const result = (title: string, turnIndex: number, steered = false) => ({ role: 'user', turnIndex, timeline: [], ...(steered ? { steered: true } : {}),
        content: `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify({ title, outcome: 'completed', summary: 'Done.', links: [`#t/${turnIndex}`] })}` });

    it('counts steered results with the turn that started the reply, until the next turn starts one', () => {
        const turns = [result('A', 0), { role: 'assistant', turnIndex: 1 }, result('B', 2, true), { role: 'assistant', turnIndex: 3 },
            { role: 'user', turnIndex: 4, content: 'hi' }, result('C', 5, true), result('D', 6)];
        const extra = steeredThreadResults(turns as never);
        expect(extra.map(items => items.map(item => item.target.title))).toEqual([['B'], [], [], [], [], [], []]);
    });

    it('shows a single result with steered ones as a "N threads" row', () => {
        const steered = relayItemsFromTurn(result('Add dark mode', 2, true));
        render(<ConversationTurnBubble turn={result('Fix Safari export', 0) as any} steeredResults={steered} />);
        fireEvent.click(screen.getByTestId('threads-chip'));
        expect(screen.getByTestId('threads-chip').textContent).toContain('2 threads');
        expect(screen.getAllByTestId('threads-chip-item').map(item => item.textContent)).toEqual(['Fix Safari export', 'Add dark mode']);
        fireEvent.click(screen.getByTestId('thread-batch-toggle'));
        expect(screen.getAllByTestId('relay-item')).toHaveLength(1);
    });
});

describe('a thread waiting on the user', () => {
    it('shows an orange dot and "Needs your answer" with the thread\'s question', () => {
        const content = `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify({
            title: 'Pick a DB', outcome: 'waiting', summary: 'Postgres or SQLite?', reason: 'Waiting for the user\'s answer.', links: ['#t/1'] })}`;
        render(<ConversationTurnBubble turn={{ role: 'user', content, timeline: [] } as any} />);
        expect(document.querySelector('[data-mark="waiting"]')).not.toBeNull();
        expect(screen.getByTestId('relay-row-waiting').textContent).toContain('Needs your answer');
        expect(screen.getByTestId('relay-item-text').textContent).toContain('Postgres or SQLite?');
        expect(screen.queryByTestId('relay-row-error')).toBeNull();
    });
});

describe('thread chips', () => {
    it('keeps the sandbox link id from a creation result, separately from any chat id', () => {
        expect(relayItemFromToolCall({
            toolName: 'send_message', args: { title: 'New task', content: 'Go' },
            result: JSON.stringify({ threadId: 'rc1', state: 'preparing' }),
        })?.target).toEqual({ orchestrator: false, title: 'New task', threadId: 'rc1' });
    });

    it.each(['Enter', ' '])('opens a newly created sandbox by link id with %s, without folding the row', key => {
        const open = vi.fn(() => true);
        render(<RelayThreadProvider value={{ titleFor: () => undefined, open }}>
            <RelayRow items={[relayItemFromToolCall({
                toolName: 'send_message', args: { title: 'New task', content: 'Go' },
                result: { threadId: 'rc1', state: 'preparing' },
            })!]} />
        </RelayThreadProvider>);
        const chip = screen.getByRole('link');
        expect(chip.tabIndex).toBe(0);
        fireEvent.keyDown(chip, { key });
        expect(open).toHaveBeenCalledWith({ orchestrator: false, title: 'New task', threadId: 'rc1' });
        expect(screen.getByTestId('relay-row-summary').getAttribute('aria-expanded')).toBe('false');
    });

    it('keeps the addressed thread id when a send failed, so the chip can still be named', () => {
        const item = relayItemFromToolCall({ id: 'f', toolName: 'send_message', status: 'completed',
            args: { thread: 'queue_remote', workspaceId: 'remote:box/ws', content: 'Limit two threads.' },
            result: JSON.stringify({ error: 'Remote follow-up failed. HTTP 404' }) });
        expect(item?.target).toEqual({ orchestrator: false, chatId: 'queue_remote' });
    });

    describe('received relay images', () => {
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

        it.each(['local', 'remote'])('shows persisted %s-owner images and opens the existing lightbox', owner => {
            const turn = turnFromProto(turnToProto({
                role: 'user', content: 'Fix this screenshot', turnIndex: 0,
                timestamp: new Date().toISOString(), timeline: [], images: [image],
                turnSource: { source: 'chat', chatId: 'queue_orch', workspaceId: `group-${owner}`, role: 'orchestrator' },
            }));
            render(<ConversationTurnBubble turn={turn} sourceSelectionId={owner === 'local' ? 'sandbox-sb' : 'remote:box:sandbox-sb'}
                sourceBaseUrl={owner === 'local' ? undefined : 'http://remote.test'} wsId="sandbox-sb" />);
            expect(screen.getByText('From')).toBeTruthy();
            expect(screen.getByRole('img', { name: 'Attached image 1' }).getAttribute('src')).toBe(image);
            fireEvent.click(screen.getByTestId('image-gallery-item'));
            expect(screen.getByTestId('image-lightbox')).toBeTruthy();
        });

        it('keeps an image-only forwarded message visible and leaves text-only messages without a gallery', () => {
            const turn = { role: 'user' as const, content: '', timestamp: '', turnIndex: 0, timeline: [],
                turnSource: { source: 'chat' as const, role: 'orchestrator' as const }, images: [image] };
            const { rerender } = render(<ConversationTurnBubble turn={turn} />);
            expect(screen.getByTestId('image-gallery')).toBeTruthy();
            rerender(<ConversationTurnBubble turn={{ ...turn, content: 'Just text', images: [] }} />);
            expect(screen.queryByTestId('image-gallery')).toBeNull();
        });
    });

    it('names an untitled thread from the project view, and opens it there without toggling the row', () => {
        const opened: unknown[] = [];
        const host: RelayThreadHost = {
            titleFor: ({ chatId }) => (chatId === 'q1' ? 'Fix remote follow-ups' : undefined),
            open: thread => { opened.push(thread); return true; },
        };
        render(
            <RelayThreadProvider value={host}>
                <RelayRow items={[
                    { key: 'a', kind: 'sent', target: { orchestrator: false, chatId: 'q1' }, content: 'Go.' },
                    { key: 'b', kind: 'sent', target: { orchestrator: false, chatId: 'q9' }, content: 'Go.' },
                ]} />
            </RelayThreadProvider>,
        );
        expect(screen.getAllByTestId('relay-thread-name').map(el => el.textContent)).toEqual(['Fix remote follow-ups', 'a thread']);
        const summary = screen.getByTestId('relay-row-summary');
        expect(summary.getAttribute('aria-expanded')).toBe('false');
        fireEvent.click(screen.getAllByTestId('relay-thread-chip')[0]);
        expect(opened).toEqual([{ orchestrator: false, chatId: 'q1' }]);
        expect(summary.getAttribute('aria-expanded')).toBe('false');
        fireEvent.keyDown(screen.getAllByTestId('relay-thread-chip')[1], { key: 'Enter' });
        expect(opened).toHaveLength(2);
    });

    it('prefers the title the message carried', () => {
        const titleFor = vi.fn(() => 'Listed title');
        render(
            <RelayThreadProvider value={{ titleFor, open: () => true }}>
                <RelayRow items={[{ key: 'a', kind: 'sent', target: { orchestrator: false, title: 'Sent title', chatId: 'q1' } }]} />
            </RelayThreadProvider>,
        );
        expect(screen.getByTestId('relay-thread-name').textContent).toBe('Sent title');
        expect(titleFor).not.toHaveBeenCalled();
    });

    it('follows the link outside a project, or when the view cannot open the thread', () => {
        window.location.hash = '';
        render(<RelayRow items={[{ key: 'a', kind: 'result', target: { orchestrator: false, title: 'T', href: '#repos/w/chats/c' } }]} defaultOpen={false} />);
        fireEvent.click(screen.getByTestId('relay-thread-chip'));
        expect(window.location.hash).toBe('#repos/w/chats/c');
        expect(screen.getByTestId('relay-row-summary').getAttribute('aria-expanded')).toBe('false');
        cleanup();
        window.location.hash = '';
        render(
            <RelayThreadProvider value={{ titleFor: () => undefined, open: () => false }}>
                <RelayRow items={[{ key: 'a', kind: 'sent', target: { orchestrator: false, title: 'T', href: '#repos/w/chats/d' } }]} />
            </RelayThreadProvider>,
        );
        fireEvent.click(screen.getByTestId('relay-thread-chip'));
        expect(window.location.hash).toBe('#repos/w/chats/d');
    });

    it('is not a link when there is nothing to open', () => {
        render(<RelayRow items={[{ key: 'a', kind: 'sent', target: { orchestrator: false, chatId: 'q1' } }]} />);
        expect(screen.getByTestId('relay-thread-chip').getAttribute('role')).toBeNull();
    });
});
