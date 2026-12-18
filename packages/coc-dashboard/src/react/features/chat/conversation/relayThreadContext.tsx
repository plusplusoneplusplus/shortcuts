/**
 * What a relay row's thread chip can learn from the view it sits in. A
 * project view knows its threads: it names a chip whose message did not carry
 * the thread's title, and opens the thread in its side panel on click instead
 * of leaving the project. Elsewhere there is no provider and the chip only
 * follows its link, when it has one.
 */

import { createContext, useContext } from 'react';

/** A chip's thread: its chat id and/or its link (a result names its thread only by link). */
export interface RelayThreadRef {
    chatId?: string;
    /** Project sandbox link id, distinct from the host's eventual chat id. */
    threadId?: string;
    href?: string;
}

export interface RelayThreadHost {
    /** The thread's title, when the view lists that thread. */
    titleFor(thread: RelayThreadRef): string | undefined;
    /** Opens the thread in the view's side panel; false when the view can't (the chip then follows its link). */
    open(thread: RelayThreadRef): boolean;
}

const RelayThreadContext = createContext<RelayThreadHost | null>(null);

export const RelayThreadProvider = RelayThreadContext.Provider;

export function useRelayThreadHost(): RelayThreadHost | null {
    return useContext(RelayThreadContext);
}
