import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One request the fixture received. */
export interface FixtureCall { method: string; path: string; authorization?: string; body: any }
export interface FixtureReply { status?: number; headers?: Record<string, string>; body: unknown }

/**
 * A local stand-in for the Copilot API. Direct HTTP runs natively (Rust), so tests
 * point the client at this server through an explicit embedder endpoint policy.
 */
export async function startCopilotFixture(reply: (path: string, body: any) => FixtureReply) {
    const calls: FixtureCall[] = [];
    const server = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : undefined;
        calls.push({ method: req.method!, path: req.url!, authorization: req.headers.authorization, body });
        const answer = reply(req.url!, body);
        res.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json', ...answer.headers });
        res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
        base, calls,
        /** Spread into a `CopilotHttpConfig` (or `direct`) to use this server. */
        endpoint: { endpoint: base, endpointPolicy: (url: URL) => url.origin === base },
        close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); },
    };
}

/** Catalog for `model`, then a completed Responses answer reporting it. */
export function responsesFixture(model: string, text: string) {
    return (path: string): FixtureReply => ({ body: path === '/models'
        ? { data: [{ id: model, supported_endpoints: ['/responses'] }] }
        : { model, status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }] } });
}
