/**
 * What a relay row's thread chip can learn from the view it sits in. A project view knows its threads: it names a
 * chip whose message did not carry the thread's title, and opens the thread in its side panel on click instead of
 * leaving the project. Elsewhere there is no provider and the chip only follows its link, when it has one.
 */

import { createContext, useContext } from 'react';

/** A chip's thread: its chat id and/or its link (a result names its thread only by link). */
export interface RelayThreadRef {
    chatId?: string;
    /** Project sandbox link id, distinct from the host's eventual chat id. */
    threadId?: string;
    href?: string;
}

export interface RelayThreadPullRequest {
    name: string;
    url: string;
    state?: string;
}

/** Where a thread's open ask_user questions are read and answered. */
export interface RelayThreadQuestions {
    /** The thread's chat id on the server that runs it. */
    chatId: string;
    /** Its workspace on that server. */
    workspaceId: string;
    /** Clone ref routing calls to that server (see useCocClient); its workspace id when local. */
    route: string;
    /** Open questions as the view's latest thread listing counts them; a change re-reads the card. */
    open: number;
}

export interface RelayThreadHost {
    /** The thread's title, when the view lists that thread. */
    titleFor(thread: RelayThreadRef): string | undefined;
    /** Opens the thread in the view's side panel; false when the view can't (the chip then follows its link). */
    open(thread: RelayThreadRef): boolean;
    /** The thread's questions source, when the view lists that thread. */
    questionsFor?(thread: RelayThreadRef): RelayThreadQuestions | undefined;
    /** The current group from the view's thread listing, when it lists the thread. */
    groupFor?(thread: RelayThreadRef): 'needsYou' | 'done' | 'working' | undefined;
    /** The current PR state from the view's thread listing, when it lists the thread. */
    pullRequestsFor?(thread: RelayThreadRef): RelayThreadPullRequest[] | undefined;
}

const RelayThreadContext = createContext<RelayThreadHost | null>(null);

export const RelayThreadProvider = RelayThreadContext.Provider;

export function useRelayThreadHost(): RelayThreadHost | null {
    return useContext(RelayThreadContext);
}
