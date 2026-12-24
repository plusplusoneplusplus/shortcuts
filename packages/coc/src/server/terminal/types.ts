/** What a page or an API client learns about a session. */
export interface TerminalSessionInfo {
    id: string;
    workspaceId: string;
    cols: number;
    rows: number;
    createdAt: number;
    lastActivity: number;
    /** The live shell's process; `null` for an exited session. */
    pid: number | null;
    status: 'running' | 'exited';
    exitedAt?: number;
    exitCode?: number;
    /** The directory the shell started in; a restart uses it again. */
    cwd: string;
    title: string;
}

/** Server → client, over `/ws/terminal`. */
export type TerminalServerMessage =
    | { type: 'terminal-created'; session: TerminalSessionInfo }
    | { type: 'terminal-output'; sessionId: string; data: string }
    | { type: 'terminal-exit'; sessionId: string; exitCode: number; signal?: number }
    | { type: 'terminal-error'; sessionId: string | null; message: string }
    | { type: 'terminal-replay'; sessionId: string; data: string; truncated: boolean };
