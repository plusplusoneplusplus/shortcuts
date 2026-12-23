/**
 * Terminals when `coc-server` owns them (`COC_STORE_OWNER_TERMINALS=server`):
 * the shells run there (`rust/server/src/terminals.rs` in coc-native), and
 * these are the same operations over the internal channel. `coc-server` answers
 * the live connections of this computer's pages itself; the others come here
 * first, for the phone and origin checks, and are then handed on.
 */
import type * as http from 'http';
import type { Duplex } from 'stream';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { internalChannel, type InternalChannelClient, type TerminalSessionInfo } from '@plusplusoneplusplus/coc-native';

import type { FrontRegistration } from '../front-events';
import { TerminalOpError, type TerminalOps, type TerminalRestart } from './terminal-ops';

type Answer<T> = { value: T } | { error: { kind: TerminalOpError['kind']; message: string } };

export function createFrontTerminalOps(channel: Pick<InternalChannelClient, 'call'> = internalChannel()): TerminalOps {
    const call = async <T>(op: string, repoId: string, id?: string): Promise<T> => {
        const answer = await channel.call<Answer<T>>('terminals', op, { repoId, id });
        if ('error' in answer) {throw new TerminalOpError(answer.error.kind, answer.error.message);}
        return answer.value;
    };
    return {
        list: repoId => call<TerminalSessionInfo[]>('list', repoId),
        delete: (repoId, id) => call<void>('delete', repoId, id),
        restart: (repoId, id) => call<TerminalRestart>('restart', repoId, id),
        hasAny: repoId => call<boolean>('has-any', repoId),
    };
}

/** The live connections whose origin and phone access were checked here. */
export function createFrontTerminalSocket(channel: Pick<InternalChannelClient, 'upgrade'> = internalChannel()) {
    const sockets = new Set<Duplex>();
    return {
        handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
            sockets.add(socket);
            socket.on('close', () => { sockets.delete(socket); });
            channel.upgrade('terminal', req, socket, head);
        },
        closeAll(): void {
            for (const socket of sockets) {socket.destroy();}
        },
    };
}

/** What `coc-server`'s terminals ask this server. */
export function terminalFrontRegistration({ dataDir, store, terminalsEnabled }: { dataDir: string; store: ProcessStore; terminalsEnabled: boolean }): FrontRegistration {
    return {
        queries: {
            /** Whether terminals are on, and the folder of a repo; no `rootPath` for an unknown one. */
            'terminal-context': async ({ repoId }) => {
                const repo = (await store.getWorkspaces()).find(workspace => workspace.id === repoId);
                return { enabled: terminalsEnabled, dataDir, rootPath: repo?.rootPath };
            },
        },
    };
}
