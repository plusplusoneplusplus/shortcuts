import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { DelegationCapabilitiesSchema, type DelegationCapabilities, type ServerService } from '@plusplusoneplusplus/coc-api';
import { create } from '@bufbuild/protobuf';
import { RemoteDelegationRequestError, type RemoteDelegationOps } from '../delegation/remote-delegation-ops';

const CODE: Record<RemoteDelegationRequestError['status'], Code> = {
    400: Code.InvalidArgument, 403: Code.PermissionDenied, 404: Code.NotFound, 503: Code.Unavailable,
};

/** The protocol's refusals keep their meaning as Connect codes; anything else is Unavailable (reconcile first). */
async function run<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof RemoteDelegationRequestError) {throw new ConnectError(error.message, CODE[error.status]);}
        throw new ConnectError('Remote admission is unavailable; reconcile before any further action.', Code.Unavailable);
    }
}

/** Server.delegation: what remote delegation this server takes; undefined when none. */
export function delegationCapabilities(ops: RemoteDelegationOps | undefined): DelegationCapabilities | undefined {
    const caps = ops?.capabilities();
    return caps ? create(DelegationCapabilitiesSchema, {
        version: caps.version, results: caps.results, senderPolling: caps.senderPolling, serverIdentity: caps.serverIdentity,
    }) : undefined;
}

/** ServerService's remote delegation RPCs (destination side, sender polling). */
export function createDelegationMethods(ops: RemoteDelegationOps | undefined):
    Pick<ServiceImpl<typeof ServerService>, 'admitDelegation' | 'getDelegationReceipt'> {
    const unavailable = () => new ConnectError('Remote delegation is unavailable.', Code.NotFound);
    return {
        admitDelegation: req => run(async () => {
            if (!ops) {throw unavailable();}
            return { receiptJson: JSON.stringify(await ops.admit(req.claimJson, req.intentJson)) };
        }),
        getDelegationReceipt: req => run(async () => {
            if (!ops) {throw unavailable();}
            return { receiptJson: JSON.stringify(await ops.receipt(req.claimJson)) };
        }),
    };
}
