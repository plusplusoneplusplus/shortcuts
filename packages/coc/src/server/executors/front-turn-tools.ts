/**
 * CoC's tools and approval cards for a chat turn that `coc-server` runs
 * (`rust/server/src/turn_tools.rs`). This process builds them as for its own
 * turns, once per turn; `coc-server` serves the tools to the agent and asks
 * here for the ones it cannot run (`agents/llm-tools/server-bridge.ts`).
 */
import { CocToolRuntime } from '../../agents/llm-tools/coc-tool-runtime';
import { serveRustTurn } from '../../agents/llm-tools/server-bridge';
import type { FrontRegistration } from '../front-events';
import type { AskUserApprovalRequest } from '../llm-tools/ask-user-tool';
import type { OpenTurnTools, TurnToolsRequest } from './chat-base-executor';

export interface FrontTurnToolsDeps {
    openTurnTools: (request: TurnToolsRequest) => Promise<OpenTurnTools>;
}

export function turnToolsFrontRegistration(deps: FrontTurnToolsDeps): FrontRegistration {
    const open = async (turn: string, sessionId: string | undefined, request: TurnToolsRequest) => {
        const opened = await deps.openTurnTools(request);
        const runtime = new CocToolRuntime(opened.context.tools, { sessionId });
        const { tools, parts } = opened.context;
        return {
            ...opened, runtime,
            answer: {
                tools: serveRustTurn(turn, request.chatId, runtime),
                overrides: tools.filter(tool => tool.overridesBuiltInTool).map(tool => tool.name),
                told: {
                    names: tools.map(tool => tool.name),
                    guidance: parts.toolGuidance,
                    canvasExtensions: parts.canvasExtensions,
                    browserGuidance: parts.browserGuidance,
                    threadsDigest: parts.projectThreadsDigest,
                },
            },
        };
    };
    /** The turns whose tools were asked for and not given back, by `coc-server`'s name for them. */
    const turns = new Map<string, ReturnType<typeof open>>();
    return {
        events: {
            /** The turn is over: its tools end, and its open approval cards go away. */
            'turn-tools-ended': {
                fields: ['turn', 'outcome'],
                handle: async ({ turn, outcome }) => {
                    // One that could not be opened has nothing to end.
                    const opened = await turns.get(turn)?.catch(() => undefined);
                    turns.delete(turn);
                    opened?.runtime.dispose();
                    await opened?.close(outcome === 'answered');
                },
            },
        },
        queries: {
            /** The tools of a turn, or the `error` that stops it. */
            'turn-tools': ({ turn, sessionId, request }) => {
                const opening = open(String(turn), typeof sessionId === 'string' ? sessionId : undefined, request as TurnToolsRequest);
                turns.set(String(turn), opening);
                return opening.then(({ answer }) => answer, error => ({ error: error instanceof Error ? error.message : String(error) }));
            },
            /** Puts an approval on a card of the turn's chat; answers once the user has, or the turn is over. */
            'turn-approval': async ({ turn, request }) => {
                const opened = await turns.get(String(turn));
                return opened?.askApproval(request as AskUserApprovalRequest);
            },
        },
    };
}
