/** coc-server's EventService passes this server's change signals on to its own clients (`rust/server/src/live.rs`). */
import type { FrontRegistration } from '../front-events';
import type { ChangeFeed, ChangeTopic } from './change-feed';

/** One signal of the feed; an absent workspace means any, absent ids mean none named. */
interface Signal { topic: ChangeTopic; workspaceId?: string; ids?: readonly string[] }

export function changesFrontRegistration(feed: Pick<ChangeFeed, 'listen'>): FrontRegistration {
    return {
        streams: {
            /**
             * Every signal, in order. A line holds all signals of one turn of
             * the event loop: one change often moves several topics, which a
             * client must get in the same round.
             */
            changes: (_body, send) => {
                let signals: Signal[] = [];
                return feed.listen((topic, workspaceId, ids) => {
                    if (signals.length === 0) {
                        setImmediate(() => {
                            send(signals);
                            signals = [];
                        });
                    }
                    signals.push({ topic, workspaceId, ids });
                });
            },
        },
    };
}
