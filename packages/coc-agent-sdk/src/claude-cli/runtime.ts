/**
 * What the Claude provider runs on: CoC's own {@link query} over the native
 * CLI connection. Rewind and fork use Claude Code's own fork flags (see
 * `./fork`), so no Agent SDK JavaScript is loaded.
 */

import { CLAUDE_AGENT_SDK_PACKAGE, query, resolveClaudeCodeBinary, type ClaudeQuery, type ClaudeQueryOptions } from './query';

export interface ClaudeRuntime {
    query(options: ClaudeQueryOptions): ClaudeQuery;
}

/** No Claude Code CLI binary is installed for this platform. */
export class ClaudeCodeNotInstalledError extends Error {
    constructor() {
        super(`Claude Code CLI not found for ${process.platform}-${process.arch} (${CLAUDE_AGENT_SDK_PACKAGE}-${process.platform}-${process.arch})`);
        this.name = 'ClaudeCodeNotInstalledError';
    }
}

/** Load the runtime. Throws {@link ClaudeCodeNotInstalledError} when the CLI binary is missing. */
export async function loadClaudeRuntime(): Promise<ClaudeRuntime> {
    if (!resolveClaudeCodeBinary()) throw new ClaudeCodeNotInstalledError();
    return { query };
}
