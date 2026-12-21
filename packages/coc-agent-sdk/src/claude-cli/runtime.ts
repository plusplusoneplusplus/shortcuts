/**
 * What the Claude provider runs on: CoC's own {@link query} over the native
 * CLI connection, plus the SDK's transcript helpers (`forkSession`,
 * `getSessionMessages`) until CoC owns those too.
 */

import { dynamicImportModule } from '../sdk-esm-loader';
import { CLAUDE_AGENT_SDK_PACKAGE, query, resolveClaudeCodeBinary, type ClaudeQuery, type ClaudeQueryOptions } from './query';

export interface ClaudeSessionMessage {
    type?: string;
    uuid?: string;
}

export type ClaudeForkSessionFn = (
    sessionId: string,
    options?: { dir?: string; upToMessageId?: string; title?: string },
) => Promise<{ sessionId: string }>;

export type ClaudeGetSessionMessagesFn = (
    sessionId: string,
    options?: { dir?: string; includeSystemMessages?: boolean },
) => Promise<ClaudeSessionMessage[]>;

export interface ClaudeRuntime {
    query(options: ClaudeQueryOptions): ClaudeQuery;
    forkSession?: ClaudeForkSessionFn;
    getSessionMessages?: ClaudeGetSessionMessagesFn;
}

/** No Claude Code CLI binary is installed for this platform. */
export class ClaudeCodeNotInstalledError extends Error {
    constructor() {
        super(`Claude Code CLI not found for ${process.platform}-${process.arch} (${CLAUDE_AGENT_SDK_PACKAGE}-${process.platform}-${process.arch})`);
        this.name = 'ClaudeCodeNotInstalledError';
    }
}

interface SdkTranscriptModule {
    forkSession?: ClaudeForkSessionFn;
    getSessionMessages?: ClaudeGetSessionMessagesFn;
    default?: { forkSession?: ClaudeForkSessionFn; getSessionMessages?: ClaudeGetSessionMessagesFn };
}

/**
 * Load the runtime. Throws {@link ClaudeCodeNotInstalledError} when the CLI
 * binary is missing; the transcript helpers are left out when the SDK can't
 * load (rewind then reports itself unsupported).
 */
export async function loadClaudeRuntime(): Promise<ClaudeRuntime> {
    if (!resolveClaudeCodeBinary()) throw new ClaudeCodeNotInstalledError();
    let sdk: SdkTranscriptModule = {};
    try {
        sdk = await dynamicImportModule<SdkTranscriptModule>(CLAUDE_AGENT_SDK_PACKAGE);
    } catch {
        // rewind and fork stay unavailable
    }
    const forkSession = sdk.forkSession ?? sdk.default?.forkSession;
    const getSessionMessages = sdk.getSessionMessages ?? sdk.default?.getSessionMessages;
    return {
        query,
        ...(typeof forkSession === 'function' ? { forkSession } : {}),
        ...(typeof getSessionMessages === 'function' ? { getSessionMessages } : {}),
    };
}
