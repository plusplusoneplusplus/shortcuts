import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import type { ServerService } from '../gen/coc/v1/server_pb';

type DelegationMethods = Pick<ServiceImpl<typeof ServerService>, 'getDelegationCapabilities' | 'admitDelegation' | 'getDelegationReceipt'>;

const parse = (json: string): Record<string, unknown> => {
    try {
        const value = JSON.parse(json) as unknown;
        if (value && typeof value === 'object' && !Array.isArray(value)) {return value as Record<string, unknown>;}
    } catch { /* below */ }
    throw new ConnectError('Invalid remote admission.', Code.InvalidArgument);
};

/**
 * The mock takes no delegations: it says so the way a server without result
 * return does, and refuses malformed requests the way the real one does.
 */
export function createMockDelegationMethods(): DelegationMethods {
    return {
        getDelegationCapabilities: () => { throw new ConnectError('Remote delegation is unavailable.', Code.NotFound); },
        admitDelegation: (req) => {
            parse(req.claimJson);
            parse(req.intentJson);
            throw new ConnectError('Remote admission is unavailable for this request.', Code.Unavailable);
        },
        getDelegationReceipt: (req) => {
            parse(req.claimJson);
            throw new ConnectError('Remote admission receipt is unavailable.', Code.NotFound);
        },
    };
}
