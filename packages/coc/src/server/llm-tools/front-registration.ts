/** What `coc-server` asks while it serves the agents' tools (`agents/llm-tools/server-bridge.ts`). */
import { runScriptCall, runServedOperation, runTurnTool, settleTurnTool } from '../../agents/llm-tools/server-bridge';
import type { FrontRegistration } from '../front-events';

const text = (value: unknown): string => typeof value === 'string' ? value : '';

export function agentToolsFrontRegistration(): FrontRegistration {
    return {
        queries: {
            /** Runs one tool of a turn; answers its MCP result, as late as the user takes. */
            'agent-tool-call': body => runTurnTool(text(body.turn), text(body.name), body.arguments),
            /** Whether a tool `coc-server` runs may, when the user has to approve it. */
            'agent-tool-approval': body => settleTurnTool(text(body.turn), typeof body.id === 'string' ? body.id : undefined, text(body.name), body.arguments),
            /** One operation of a tool `coc-server` runs. */
            'agent-tool-op': body => runServedOperation(text(body.turn), text(body.tool), text(body.request)),
        },
        streams: {
            /** One call of a turn's script: its MCP result is the only line. A stream that ends first ends the call. */
            'agent-script-call': (body, send) => {
                const ended = new AbortController();
                void runScriptCall(text(body.turn), text(body.id), text(body.name), body.arguments, ended.signal).then(send);
                return () => ended.abort();
            },
        },
    };
}
