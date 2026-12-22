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

// ============================================================================
// Server → Client messages (sent over WebSocket)
// ============================================================================

export type TerminalServerMessage =
    | { type: 'terminal-created'; session: TerminalSessionInfo }
    | { type: 'terminal-output'; sessionId: string; data: string }
    | { type: 'terminal-exit'; sessionId: string; exitCode: number; signal?: number }
    | { type: 'terminal-error'; sessionId: string | null; message: string }
    | { type: 'terminal-replay'; sessionId: string; data: string; truncated: boolean };
