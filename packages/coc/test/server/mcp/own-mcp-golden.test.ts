/**
 * What `/mcp` says, for coc-server, which answers it itself when no Node server
 * runs (`own_mcp.rs`): the tools as clients see them (`tools.json`, which it
 * sends) and its answers to well and badly formed requests (`protocol.json`,
 * which its tests answer again). `COC_UPDATE_FIXTURES=1` writes both again.
 */

import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatToolsClient } from '../../../src/server/mcp/chat-tools';
import { createMcpRequestHandler } from '../../../src/server/mcp/mcp-routes';

const FIXTURES = path.resolve(__dirname, '../../../../coc-native/rust/server/src/own_mcp');
const BOTH = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

const request = (method: string, params: unknown = {}, id: unknown = 1) => ({ jsonrpc: '2.0', id, method, params });
const start = (protocolVersion: string) => request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'a', version: '1' } });
const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
const tool = (name: string, args?: unknown) => request('tools/call', { name, arguments: args });

const CASES: Array<{ name: string; headers?: Record<string, string>; body: unknown }> = [
    { name: 'starts', body: start('2025-06-18') },
    { name: 'starts with an unknown version', body: start('1999-01-01') },
    { name: 'ping', body: request('ping', {}, 'a') },
    { name: 'a notification', body: notification },
    { name: 'an unknown method', body: request('resources/list') },
    { name: 'no JSON', body: '{' },
    { name: 'no message', body: { a: 1 } },
    { name: 'an empty list', body: [] },
    { name: 'a list', body: [request('ping'), request('ping', {}, 2)] },
    { name: 'a list with one request', body: [request('ping'), notification] },
    { name: 'a list that starts', body: [start('2025-06-18'), request('ping', {}, 2)] },
    { name: 'too long a list', body: Array.from({ length: 101 }, () => notification) },
    { name: 'no accept', headers: { 'content-type': 'application/json' }, body: request('ping') },
    { name: 'only JSON accepted', headers: { ...BOTH, accept: 'application/json' }, body: request('ping') },
    { name: 'no JSON type', headers: { ...BOTH, 'content-type': 'text/plain' }, body: request('ping') },
    { name: 'an unknown version', headers: { ...BOTH, 'mcp-protocol-version': '1.0' }, body: request('ping') },
    { name: 'an unknown tool', body: tool('nope', {}) },
    { name: 'no arguments', body: tool('get_chat') },
    { name: 'too small a number', body: tool('list_chats', { limit: 0 }) },
    { name: 'no whole number', body: tool('list_chats', { limit: 1.5 }) },
    { name: 'too big a number', body: tool('get_chat', { chatId: 'a', waitSeconds: 121 }) },
    { name: 'no number', body: tool('list_chats', { limit: '3' }) },
    { name: 'no option', body: tool('list_chats', { status: 'x' }) },
    { name: 'not the only option', body: tool('update_remote_server', { server: 'a', action: 'x' }) },
    { name: 'a missing option', body: tool('manage_sandbox', {}) },
    { name: 'two mistakes', body: tool('list_chats', { workspaceId: null, limit: 101 }) },
    { name: 'an empty text', body: tool('send_message', { content: '' }) },
    { name: 'an empty array', body: tool('send_message', { content: 'a', repos: [] }) },
    { name: 'a mistake in an array', body: tool('send_message', { content: 'a', repos: [{ url: 'a' }, { url: '', readOnly: 1 }] }) },
    { name: 'a mistake in an object', body: tool('send_message', { content: 'a', autoCompact: { enabled: true, thresholdTokens: 0 } }) },
    { name: 'no place', body: tool('send_message', { content: 'a', unknown: 1 }) },
    { name: 'two places', body: tool('send_message', { content: 'a', workspaceId: 'ws', project: 'p' }) },
    { name: 'a server without a project', body: tool('send_message', { content: 'a', workspaceId: 'ws', server: 'local' }) },
    { name: 'a place for a known thread', body: tool('send_message', { content: 'a', thread: 't', title: 'T', project: 'p' }) },
    { name: 'a blank message', body: tool('send_message', { content: ' ', workspaceId: 'ws' }) },
    { name: 'an unknown server', body: tool('get_chat', { chatId: 'remote:nas:1' }) },
];

function matches(file: string, value: unknown): void {
    const written = path.join(FIXTURES, file);
    if (process.env.COC_UPDATE_FIXTURES) {fs.writeFileSync(written, `${JSON.stringify(value, null, 1)}\n`);}
    expect(value).toEqual(JSON.parse(fs.readFileSync(written, 'utf8')));
}

describe('what /mcp says, for coc-server', () => {
    let server: http.Server | undefined;
    afterEach(() => new Promise<void>(resolve => { server ? server.close(() => resolve()) : resolve(); }));

    it('is in the fixtures', async () => {
        const never = vi.fn();
        const handle = createMcpRequestHandler({
            isEnabled: () => true,
            getClient: () => ({} as ChatToolsClient),
            listServers: never, updateServer: never, manageSandbox: never, startSandboxThread: never, startProjectThread: never,
        });
        server = http.createServer((req, res) => { handle(req, res); });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
        const ask = async (headers: Record<string, string>, body: unknown) => {
            const response = await fetch(url, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
            const text = await response.text();
            return { status: response.status, answer: text ? JSON.parse(text) : null };
        };

        matches('tools.json', (await ask(BOTH, request('tools/list'))).answer.result);
        const answered = [];
        for (const { name, headers = BOTH, body } of CASES) {
            answered.push({ name, headers, body, ...await ask(headers, body) });
        }
        matches('protocol.json', answered);
    });
});
