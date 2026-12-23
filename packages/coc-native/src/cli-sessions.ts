/**
 * GitHub Copilot CLI sessions on this machine, natively
 * (`rust/core/src/cli_sessions/`): their list, narrowed to a repo, and the
 * import of one as a chat. `~/.copilot` is only read, on a libuv worker.
 */

import * as os from 'node:os';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { reviveProcess } from './process-store';

/** The exact addon slice this capability requires. */
export interface NativeCliSessionsAddon {
    NativeCopilotCliSessions: typeof Bindings.NativeCopilotCliSessions;
    copilotSessionStateDir: typeof Bindings.copilotSessionStateDir;
    isSafeCopilotSessionId: typeof Bindings.isSafeCopilotSessionId;
    isSessionFolderWithin: typeof Bindings.isSessionFolderWithin;
}

const EXPORTS: readonly (keyof NativeCliSessionsAddon)[] = [
    'NativeCopilotCliSessions', 'copilotSessionStateDir', 'isSafeCopilotSessionId', 'isSessionFolderWithin',
];

let cached: NativeCliSessionsAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeCliSessions(): NativeCliSessionsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && EXPORTS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeCliSessionsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the CLI sessions capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** One listed Copilot CLI session. */
export interface CopilotCliSessionInfo {
    id: string;
    /** The CLI's summary or name, else the first user message (one line). */
    title: string;
    /** Folder the session started in (its git root when known). */
    folder: string;
    branch?: string;
    createdAt?: Date;
    updatedAt: Date;
}

export type CopilotCliSessionQuery = Bindings.CopilotCliSessionQuery;

/** `~/.copilot/session-state`, honouring `COPILOT_HOME` like the CLI does. */
export function defaultCopilotSessionStateDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
    return loadNativeCliSessions().copilotSessionStateDir(home, env.COPILOT_HOME);
}

/** A session id is one safe path segment. */
export function isSafeCopilotSessionId(id: string): boolean {
    return loadNativeCliSessions().isSafeCopilotSessionId(id);
}

/** Whether `folder` is `root` or inside it (separators, trailing slash and case-insensitive file systems normalized). */
export function isSessionFolderWithin(folder: string, root: string): boolean {
    return loadNativeCliSessions().isSessionFolderWithin(folder, root);
}

/** The sessions of one `session-state` folder. A session's files are read again only when they change. */
export class CopilotCliSessions {
    private readonly native: Bindings.NativeCopilotCliSessions;

    constructor(sessionStateDir: string = defaultCopilotSessionStateDir()) {
        this.native = new (loadNativeCliSessions().NativeCopilotCliSessions)(sessionStateDir);
    }

    /**
     * One page of the sessions the CLI started with a user message in them,
     * newest activity first, and how many match in all.
     */
    async list(query: CopilotCliSessionQuery): Promise<{ sessions: CopilotCliSessionInfo[]; total: number }> {
        const { sessions, total } = await this.native.list(query);
        return {
            sessions: sessions.map(({ createdAtMs, updatedAtMs, ...session }) => ({
                ...session,
                ...(createdAtMs !== undefined ? { createdAt: new Date(createdAtMs) } : {}),
                updatedAt: new Date(updatedAtMs),
            })),
            total,
        };
    }

    /**
     * A session as a new, idle chat process bound to it, or undefined when it
     * has no readable history. `TProcess` is the caller's process type.
     */
    async importChat<TProcess>(sessionId: string, chat: Bindings.CopilotCliNewChat): Promise<TProcess | undefined> {
        const json = await this.native.importChat(sessionId, chat);
        return json === null ? undefined : reviveProcess(JSON.parse(json)) as TProcess;
    }
}
