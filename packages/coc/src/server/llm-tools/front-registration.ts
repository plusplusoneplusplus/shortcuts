/** What `coc-server` asks while it serves the agents' tools (`agents/llm-tools/server-bridge.ts`). */
import { runServedOperation, runTurnTool } from '../../agents/llm-tools/server-bridge';
import type { FrontRegistration } from '../front-events';

const text = (value: unknown): string => typeof value === 'string' ? value : '';

export function agentToolsFrontRegistration(): FrontRegistration {
    return {
        queries: {
            /** Runs one tool of a turn; answers its MCP result, as late as the user takes. */
            'agent-tool-call': body => runTurnTool(text(body.turn), text(body.name), body.arguments),
            /** One operation of a tool `coc-server` runs. */
            'agent-tool-op': body => runServedOperation(text(body.turn), text(body.tool), text(body.request)),
        },
    };
}
