import { describe, expect, it } from 'vitest';
import { appendUserTurn, applyStreamEvent, finishStreaming, isTerminalStatus, toChatTurns, type ChatTurn } from '../src/core/chat';

const base: ChatTurn[] = [
  { role: 'user', content: 'hi', turnIndex: 0 },
  { role: 'assistant', content: 'hello', turnIndex: 1 },
];

describe('chat stream state', () => {
  it('maps server turns and keeps the streaming flag', () => {
    expect(toChatTurns([
      { role: 'user', content: 'a', timestamp: '', turnIndex: 0 },
      { role: 'assistant', content: 'b', timestamp: '', turnIndex: 1, streaming: true },
    ])).toEqual([
      { role: 'user', content: 'a', turnIndex: 0 },
      { role: 'assistant', content: 'b', turnIndex: 1, streaming: true },
    ]);
    expect(toChatTurns(undefined)).toEqual([]);
  });

  it('hides the blocks the server injects into user prompts, like the dashboard', () => {
    const content = '<coc-chat-mode>\nread-only\n</coc-chat-mode>\n\nHello from the phone';
    expect(toChatTurns([
      { role: 'user', content, timestamp: '', turnIndex: 0 },
      { role: 'assistant', content, timestamp: '', turnIndex: 1 },
    ]).map(turn => turn.content)).toEqual(['Hello from the phone', content]);
  });

  it('appends a user turn with the next index', () => {
    expect(appendUserTurn(base, 'more').at(-1)).toEqual({ role: 'user', content: 'more', turnIndex: 2 });
    expect(appendUserTurn([], 'first')).toEqual([{ role: 'user', content: 'first', turnIndex: 0 }]);
  });

  it('starts a streaming assistant turn on the first chunk and extends it after', () => {
    const asked = appendUserTurn(base, 'more');
    const one = applyStreamEvent(asked, 'chunk', { content: 'Sure' });
    expect(one.at(-1)).toEqual({ role: 'assistant', content: 'Sure', turnIndex: 3, streaming: true });
    const two = applyStreamEvent(one, 'chunk', { content: ', done.' });
    expect(two).toHaveLength(4);
    expect(two.at(-1)?.content).toBe('Sure, done.');
  });

  it('does not extend a finished assistant turn', () => {
    const next = applyStreamEvent(base, 'chunk', { content: 'new' });
    expect(next).toHaveLength(3);
    expect(next[1].content).toBe('hello');
  });

  it('replaces turns from a snapshot and ignores empty chunks and unknown events', () => {
    const snap = applyStreamEvent(base, 'conversation-snapshot', { turns: [{ role: 'user', content: 'x', timestamp: '', turnIndex: 0 }] });
    expect(snap).toEqual([{ role: 'user', content: 'x', turnIndex: 0 }]);
    expect(applyStreamEvent(base, 'conversation-snapshot', {})).toEqual(base);
    expect(applyStreamEvent(base, 'chunk', { content: '' })).toEqual(base);
    expect(applyStreamEvent(base, 'tool-start', { name: 'grep' })).toEqual(base);
  });

  it('clears the streaming flag when the reply ends', () => {
    const streaming = applyStreamEvent(base, 'chunk', { content: 'x' });
    expect(finishStreaming(streaming).every(turn => !turn.streaming)).toBe(true);
  });

  it('knows terminal statuses', () => {
    expect(isTerminalStatus('completed')).toBe(true);
    expect(isTerminalStatus('failed')).toBe(true);
    expect(isTerminalStatus('cancelled')).toBe(true);
    expect(isTerminalStatus('running')).toBe(false);
    expect(isTerminalStatus(undefined)).toBe(false);
  });
});
