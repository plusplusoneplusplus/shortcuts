/**
 * Mock terminals: the mock server has no PTYs, so every repo lists none and
 * Delete/Restart answer NOT_FOUND, like a server whose sessions are gone.
 */

import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import type { ServerService } from '../gen/coc/v1/server_pb';

type TerminalRpcs = Pick<ServiceImpl<typeof ServerService>, 'listTerminals' | 'deleteTerminal' | 'restartTerminal'>;

export function createMockTerminals(): TerminalRpcs {
    const missing = (id: string) => new ConnectError(`terminal session ${id} not found`, Code.NotFound);
    return {
        listTerminals: () => ({ terminals: [] }),
        deleteTerminal: (req) => { throw missing(req.id); },
        restartTerminal: (req) => { throw missing(req.id); },
    };
}
