import { describe, expect, it, vi } from 'vitest';
import { CocClient, type ConversationSnapshotPayload } from '../../src';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  listeners = new Map<string, (event: MessageEvent) => void>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    this.listeners.set(type, listener);
  }

  removeEventListener(type: string): void {
    this.listeners.delete(type);
  }
}

describe('ProcessSseClient', () => {
  it('subscribes to every named event emitted by the server', () => {
    const server = readFileSync(resolve(__dirname, '../../../coc/src/server/streaming/sse-handler.ts'), 'utf8');
    const emitted = new Set<string>();
    const sourceFile = ts.createSourceFile('sse-handler.ts', server, ts.ScriptTarget.Latest, true);
    function collectEvents(node: ts.Node): void {
      // Events go out through `send(name, data)` (the ChatActivitySink every transport
      // shares) or directly through `writeNamedEvent(res, name, data)`.
      const callee = ts.isCallExpression(node) && ts.isIdentifier(node.expression) ? node.expression.text : '';
      if (ts.isCallExpression(node) && (callee === 'send' || callee === 'writeNamedEvent')) {
        const name = node.arguments[callee === 'send' ? 0 : 1];
        // The SSE sink adapter forwards whatever name `send` got; those names are checked at the `send` calls.
        const isSinkAdapter = callee === 'writeNamedEvent' && ts.isArrowFunction(node.parent) && ts.isPropertyAssignment(node.parent.parent) && node.parent.parent.name.getText() === 'send';
        if (!isSinkAdapter) {
          // A dynamic event name needs explicit coverage rather than silently evading parity.
          expect(name && ts.isStringLiteralLike(name), 'Server event names must be statically enumerable').toBe(true);
          if (name && ts.isStringLiteralLike(name)) emitted.add(name.text);
        }
      }
      ts.forEachChild(node, collectEvents);
    }
    collectEvents(sourceFile);
    expect(emitted.size).toBeGreaterThan(0);
    FakeEventSource.instances = [];
    const onTypedEvent = vi.fn();
    const client = new CocClient({ EventSource: FakeEventSource });
    const stream = client.processes.stream('p1', { onEvent: vi.fn(), onTypedEvent });
    const source = FakeEventSource.instances[0];
    expect([...source.listeners.keys()].sort()).toEqual([...emitted].sort());
    for (const event of emitted) {
      if (event === 'done') continue;
      const message = { data: '{"value":1}' } as MessageEvent;
      source.listeners.get(event)!(message);
      expect(onTypedEvent).toHaveBeenLastCalledWith(event, { value: 1 }, message);
    }
    stream.close();
    expect(source.listeners.size).toBe(0);
  });

  it('dispatches stream events and closes on done', () => {
    FakeEventSource.instances = [];
    const onEvent = vi.fn();
    const onDone = vi.fn();
    const client = new CocClient({
      baseUrl: 'http://localhost:4000',
      fetch: (() => Promise.resolve(new Response('{}'))) as typeof fetch,
      EventSource: FakeEventSource,
    });

    client.processes.stream('proc/1', { workspaceId: 'repo/a', onEvent, onDone });
    const source = FakeEventSource.instances[0];
    source.onmessage?.({ data: JSON.stringify({ type: 'chunk', text: 'hello' }) } as MessageEvent);
    source.listeners.get('done')?.({ data: '' } as MessageEvent);

    expect(source.url).toBe('http://localhost:4000/api/processes/proc%2F1/stream?workspace=repo%2Fa');
    expect(onEvent).toHaveBeenCalledWith({ type: 'chunk', text: 'hello' });
    expect(onDone).toHaveBeenCalled();
    expect(source.closed).toBe(true);
  });

  it('close aborts the underlying EventSource', () => {
    FakeEventSource.instances = [];
    const client = new CocClient({
      fetch: (() => Promise.resolve(new Response('{}'))) as typeof fetch,
      EventSource: FakeEventSource,
    });

    const stream = client.processes.stream('p1', { onEvent: vi.fn() });
    stream.close();

    expect(FakeEventSource.instances[0].closed).toBe(true);
  });

  it('dispatches safe control and explicit release on a clone-qualified conversation snapshot', () => {
    FakeEventSource.instances = [];
    const received: unknown[] = [];
    const client = new CocClient({ baseUrl: 'https://clone.example.test', EventSource: FakeEventSource });
    const stream = client.processes.stream('topic', {
      workspaceId: 'ws-remote', onEvent: vi.fn(),
      onTypedEvent: (type, event) => { if (type === 'conversation-snapshot') received.push(event); },
    });
    const source = FakeEventSource.instances[0];
    const snapshot: ConversationSnapshotPayload = {
      turns: [],
      botControl: { state: 'active', source: 'whatsapp', controllerLabel: 'WhatsApp bridge' },
    };
    for (const payload of [snapshot, { turns: [], botControl: null }, { turns: [] }]) {
      source.listeners.get('conversation-snapshot')!({ data: JSON.stringify(payload) } as MessageEvent);
    }
    expect(source.url).toBe('https://clone.example.test/api/processes/topic/stream?workspace=ws-remote');
    expect(received).toEqual([snapshot, { turns: [], botControl: null }, { turns: [] }]);
    stream.close();
  });
});
