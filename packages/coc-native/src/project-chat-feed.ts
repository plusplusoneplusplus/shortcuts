/**
 * A project's aggregated chat list, run natively
 * (`rust/core/src/project_activity/feed.rs`): the chats of the project and of
 * every member repo, one page at a time, newest activity first.
 *
 * The caller reads each source and adds it; the feed decides what is listed,
 * in which order, and the counts, and answers with references to the caller's
 * own records. Rows cross as one JSON text per source and whole chats are
 * loaded only for the page, so a project with thousands of chats does not
 * hold the event loop. coc's `workspaces/repo-group-chat-feed.ts` drives it.
 */

import type * as Bindings from './native-bindings';
import { loadNativeProjectActivity, runProjectActivityOp } from './project-activity';

/** The feed's validated query. */
export interface ProjectChatFeedQuery {
    limit: number;
    cursor?: string;
    owners?: string[];
    statuses: Array<'running' | 'queued' | 'completed' | 'failed' | 'cancelled'>;
    archived: 'exclude' | 'only' | 'include';
    type?: string;
    q?: string;
}

/** Raised for a cursor from another membership or filter set; the client restarts from page one. */
export class StaleRepoGroupCursorError extends Error {
    readonly code = 'STALE_CURSOR';
    constructor() {
        super('The chat list changed; reload from the first page.');
        this.name = 'StaleRepoGroupCursorError';
    }
}

export class InvalidRepoGroupChatQueryError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InvalidRepoGroupChatQueryError';
    }
}

/** Parse and validate the feed's query string. */
export function parseRepoGroupChatFeedQuery(params: URLSearchParams): ProjectChatFeedQuery {
    const { query, invalid } = runProjectActivityOp<{ query?: ProjectChatFeedQuery; invalid?: string }>({ op: 'parseFeedQuery', params: [...params] });
    if (!query) throw new InvalidRepoGroupChatQueryError(invalid ?? 'Invalid query');
    return query;
}

/** One queue record as the feed reads it. */
export interface FeedQueueTask {
    /** The chat's process id; a record without one is not listed. */
    id?: string;
    type?: unknown;
    /** Internal work, such as a step of a dream run. */
    hidden?: boolean;
    /** Latest activity, epoch ms. */
    ms: number;
    /** What a search matches besides the chat's own messages. */
    text: string;
}

/** `[source, record]`, or `[source, chat id]` for a finished chat. */
export interface ProjectChatFeedPage {
    membershipKey: string;
    running: Array<[number, number]>;
    queued: Array<[number, number]>;
    history: Array<[number, string]>;
    /** First page of a list only. */
    pinned: Array<[number, string]>;
    hasMore: boolean;
    nextCursor?: string;
}

export interface ProjectChatFeedCounts {
    total: number;
    running: number;
    queued: number;
    history: number;
    unread?: number;
    byOwner: Record<string, number>;
    partial: boolean;
}

/** One request's feed. Sources are numbered in the order given: the project first, then its members. */
export class ProjectChatFeed {
    private readonly native: Bindings.NativeProjectChatFeed;

    constructor(workspaceIds: string[], query: ProjectChatFeedQuery) {
        this.native = new (loadNativeProjectActivity().NativeProjectChatFeed)(workspaceIds, JSON.stringify(query));
    }

    /** Whether the owner filter lists this source. */
    isSelected(source: number): boolean {
        return this.native.isSelected(source);
    }

    /** The source could not be read. */
    fail(source: number): void {
        this.native.fail(source);
    }

    /** Adds a source's queue. Records are numbered running first. */
    addQueue(source: number, queue: { running: FeedQueueTask[]; queued: FeedQueueTask[] }): void {
        this.native.addQueue(source, JSON.stringify(queue));
    }

    /**
     * Adds a source's stored chats (the store's `processHeadsJson`). Answers
     * the chats to load for the active sections: with the queue record that
     * lists them, or their status when they run without one.
     */
    addChats(source: number, headsJson: string): Array<[id: string, recordOrStatus: number | 'running' | 'queued']> {
        return JSON.parse(this.native.addChats(source, headsJson));
    }

    /** Adds the loaded chats that run without a queue record; `at` is the caller's record number. */
    addActive(source: number, chats: Array<{ id: string; at: number; text: string }>): void {
        this.native.addActive(source, JSON.stringify(chats));
    }

    /** Closes a source; `hits` are the chats whose messages match the search. */
    finish(source: number, hits?: Iterable<string>): void {
        this.native.finish(source, hits && [...hits]);
    }

    /** @throws StaleRepoGroupCursorError, InvalidRepoGroupChatQueryError for a cursor that is not this list's. */
    page(): ProjectChatFeedPage {
        const page = JSON.parse(this.native.page()) as ProjectChatFeedPage & { error?: 'stale' | 'invalid' };
        if (page.error === 'stale') throw new StaleRepoGroupCursorError();
        if (page.error) throw new InvalidRepoGroupChatQueryError('Invalid "cursor" parameter');
        return page;
    }

    /** The workspace each chat is listed from; undefined when it is not listed. */
    ownersOf(ids: string[]): Array<string | undefined> {
        return (JSON.parse(this.native.ownersOf(JSON.stringify(ids))) as Array<string | null>).map(owner => owner ?? undefined);
    }

    /** Finished chats of a source not seen since they ended. `headsJson` when they were not added. */
    unread(source: number, seen: Record<string, string>, headsJson?: string): number {
        return this.native.unread(source, JSON.stringify(seen), headsJson);
    }

    counts(unread?: number): ProjectChatFeedCounts {
        return JSON.parse(this.native.counts(unread));
    }
}
