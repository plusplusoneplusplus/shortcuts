import type { ServiceImpl } from '@connectrpc/connect';
import type { PeerService } from '../gen/coc/v1/peer_pb';

/**
 * PeerService for the mock server: it has no features listening, so every
 * delivered event is accepted (as an unknown type is on a real server), it
 * keeps no events for anyone, its stream only beats, and it sends no requests,
 * so an answer has nothing to match.
 */
export function createMockPeerService(heartbeatMs: number): ServiceImpl<typeof PeerService> {
    return {
        deliver: req => ({ results: req.events.map(e => ({ id: e.id, accepted: true, resultJson: '', error: '' })) }),
        stream: async function* (_req, context) {
            while (!context.signal.aborted) {
                yield { item: { case: 'heartbeat', value: true } };
                await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, heartbeatMs);
                    context.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
                });
            }
        },
        ack: () => ({}),
        answer: () => ({}),
        fetch: () => ({ found: false }),
        put: () => ({ known: false }),
    };
}
