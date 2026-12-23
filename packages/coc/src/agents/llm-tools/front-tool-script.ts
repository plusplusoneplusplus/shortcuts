/**
 * A `run_tool_script` script run by `coc-server`
 * (`COC_STORE_OWNER_TOOL_SCRIPTS=server`, `rust/server/src/tool_scripts.rs` in
 * coc-native), which starts a Node process for it and holds its limits. The
 * script's tool calls come back here, to the turn's own runtime.
 */
import * as crypto from 'crypto';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { ToolEvent } from '../types';
import { ELECTRON_RUN_AS_NODE_ENV } from './mcp-config';
import type { ToolScriptRunOptions, ToolScriptRunResult } from './tool-script-runner';

export type ToolScriptFrontChannel = Pick<InternalChannelClient, 'call' | 'stream'>;

type Line =
    | { kind: 'started' | 'ping' }
    | { kind: 'event'; text: string }
    | { kind: 'call'; id: string; name: string; text: string }
    | { kind: 'drop'; id: string }
    | { kind: 'done'; ok: boolean; text: string };

/** Run one script to completion. Never throws. */
export async function runToolScriptInFront(
    opts: ToolScriptRunOptions, channel: ToolScriptFrontChannel = internalChannel(),
): Promise<ToolScriptRunResult> {
    const run = crypto.randomUUID();
    const closing = new AbortController();
    const calls = new Map<string, AbortController>();
    /** The calls shown as started and not yet as ended. */
    const open = new Map<string, ToolEvent>();
    let done: ToolScriptRunResult | undefined;
    let failure = 'coc-server ended the script without a result';

    const fail = (error: unknown): void => {
        failure = error instanceof Error ? error.message : String(error);
        closing.abort();
    };
    const tell = (op: string, body: object): void => {
        channel.call('tool_scripts', op, { run, ...body }).catch(error => { if (!done) {fail(error);} });
    };
    const emit = (event: ToolEvent): void => {
        if (event.type === 'tool-start') {open.set(event.toolCallId!, event);} else {open.delete(event.toolCallId!);}
        try {
            opts.onToolEvent?.(event);
        } catch {
            // An observer must never break the script.
        }
    };
    const callTool = async (id: string, name: string, args: unknown): Promise<void> => {
        const controller = new AbortController();
        calls.set(id, controller);
        const { content, isError } = await opts.runtime.callTool(name, args, { signal: controller.signal, toolCallId: id });
        if (controller.signal.aborted) {return;}
        const text = content[0].text;
        tell('answer', isError
            ? { id, error: text || `${name} failed` }
            : { id, text, images: content.filter(part => part.type === 'image').length });
    };
    const cancel = (): void => tell('cancel', {});

    const onLine = (value: unknown): void => {
        const line = value as Line;
        if (line.kind === 'started') {
            opts.signal?.addEventListener('abort', cancel, { once: true });
            if (opts.signal?.aborted) {cancel();}
        } else if (line.kind === 'event') {
            emit(JSON.parse(line.text) as ToolEvent);
        } else if (line.kind === 'call') {
            void callTool(line.id, line.name, JSON.parse(line.text)).catch(fail);
        } else if (line.kind === 'drop') {
            calls.get(line.id)?.abort();
        } else if (line.kind === 'done') {
            done = { ok: line.ok, ...JSON.parse(line.text) as Omit<ToolScriptRunResult, 'ok'> };
        }
    };
    try {
        await channel.stream('tool_scripts', 'run', {
            run,
            code: opts.code,
            node: process.execPath,
            env: { [ELECTRON_RUN_AS_NODE_ENV]: '1' },
            tools: opts.runtime.listTools().map(tool => tool.name),
            callId: opts.scriptToolCallId,
            depth: opts.depth,
            state: opts.state === undefined ? undefined : JSON.stringify(opts.state),
            requireJsonResult: opts.requireJsonResult === true,
            allowNested: opts.allowNestedScripts !== false,
        }, onLine, closing.signal);
    } catch (error) {
        if (!closing.signal.aborted) {fail(error);}
    } finally {
        opts.signal?.removeEventListener('abort', cancel);
        for (const controller of calls.values()) {controller.abort();}
        for (const { toolCallId, toolName, parentToolCallId } of [...open.values()]) {
            emit({ type: 'tool-failed', toolCallId, toolName, parentToolCallId, error: 'aborted' });
        }
    }
    return done ?? { ok: false, error: { name: 'Error', message: failure }, logs: [], calls: [], callCount: 0 };
}
