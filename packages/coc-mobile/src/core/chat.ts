import type { ConversationTurn } from '@plusplusoneplusplus/coc-client';
// Shared with the web dashboard as-is: strips the mode/style/skills blocks the
// server prepends to user prompts. Moves to a shared package with the hooks.
import { extractInjectedBlocks } from '../../../coc/src/server/spa/client/react/features/chat/conversation/injectedBlocks';

/** The slice of a conversation turn the POC renders. */
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
  turnIndex: number;
  streaming?: boolean;
}

export function toChatTurns(turns: readonly ConversationTurn[] | undefined): ChatTurn[] {
  return (turns ?? []).map(turn => ({
    role: turn.role,
    content: displayContent(turn),
    turnIndex: turn.turnIndex,
    ...(turn.streaming === true ? { streaming: true } : {}),
  }));
}

/** Add the user's message before the server echoes it back. */
export function appendUserTurn(turns: readonly ChatTurn[], content: string): ChatTurn[] {
  return [...turns, { role: 'user', content, turnIndex: nextTurnIndex(turns) }];
}

/**
 * Apply one named SSE event from `/api/processes/:id/stream`, the same stream
 * the dashboard's chat view reads. Unknown events leave the turns unchanged.
 */
export function applyStreamEvent(turns: readonly ChatTurn[], eventType: string, payload: unknown): ChatTurn[] {
  const data = (payload ?? {}) as Record<string, unknown>;
  switch (eventType) {
    case 'conversation-snapshot':
      return Array.isArray(data.turns) ? toChatTurns(data.turns as ConversationTurn[]) : [...turns];
    case 'chunk': {
      const chunk = typeof data.content === 'string' ? data.content : '';
      if (!chunk) return [...turns];
      const last = turns[turns.length - 1];
      if (last?.role === 'assistant' && last.streaming) {
        return [...turns.slice(0, -1), { ...last, content: last.content + chunk }];
      }
      return [...turns, { role: 'assistant', content: chunk, turnIndex: nextTurnIndex(turns), streaming: true }];
    }
    default:
      return [...turns];
  }
}

/** Mark the streaming reply as finished. */
export function finishStreaming(turns: readonly ChatTurn[]): ChatTurn[] {
  return turns.map(turn => (turn.streaming ? { role: turn.role, content: turn.content, turnIndex: turn.turnIndex } : turn));
}

function displayContent(turn: ConversationTurn): string {
  const content = typeof turn.content === 'string' ? turn.content : '';
  return turn.role === 'user' ? extractInjectedBlocks(content).text : content;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export function isTerminalStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_STATUSES.has(status);
}

function nextTurnIndex(turns: readonly ChatTurn[]): number {
  return turns.reduce((max, turn) => Math.max(max, turn.turnIndex + 1), 0);
}
