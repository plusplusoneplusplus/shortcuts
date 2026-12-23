import type { TerminalSessionInfo } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Client → Server messages (sent over WebSocket)
// ============================================================================

export type TerminalClientMessage =
    | { type: 'terminal-create'; workspaceId: string; cols?: number; rows?: number }
    | { type: 'terminal-attach'; sessionId: string }
    | { type: 'terminal-input'; sessionId: string; data: string }
    | { type: 'terminal-resize'; sessionId: string; cols: number; rows: number }
    | { type: 'terminal-close'; sessionId: string };

export function isTerminalClientMessage(message: unknown): message is TerminalClientMessage {
    if (typeof message !== 'object' || message === null || Array.isArray(message) || !('type' in message)) {
        return false;
    }
    const dimension = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value > 0;
    if (message.type === 'terminal-create') {
        return 'workspaceId' in message && typeof message.workspaceId === 'string'
            && (!('cols' in message) || dimension(message.cols))
            && (!('rows' in message) || dimension(message.rows));
    }
    if (!('sessionId' in message) || typeof message.sessionId !== 'string') {return false;}
    switch (message.type) {
        case 'terminal-attach':
        case 'terminal-close':
            return true;
        case 'terminal-input':
            return 'data' in message && typeof message.data === 'string';
        case 'terminal-resize':
            return 'cols' in message && dimension(message.cols) && 'rows' in message && dimension(message.rows);
        default:
            return false;
    }
}

// ============================================================================
// Server → Client messages (sent over WebSocket)
// ============================================================================

export type TerminalServerMessage =
    | { type: 'terminal-created'; session: TerminalSessionInfo }
    | { type: 'terminal-output'; sessionId: string; data: string }
    | { type: 'terminal-exit'; sessionId: string; exitCode: number; signal?: number }
    | { type: 'terminal-error'; sessionId: string | null; message: string }
    | { type: 'terminal-replay'; sessionId: string; data: string; truncated: boolean };
