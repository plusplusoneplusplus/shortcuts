/**
 * Search must match and show only what the user typed. A stored user turn
 * starts with blocks the server injects (chat style, selected skills, chat
 * mode); they used to be indexed, so searching "Fix stale restart" showed
 * "...Avoid defensive language..." from the hidden style block, and words that
 * only appear in that block matched every styled chat.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    INJECTED_PROMPT_BLOCK_TAGS,
    visiblePromptText,
} from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { SqliteProcessStore } from '../src/sqlite-process-store';

const STYLE_BLOCK = '<chat-style>\nSelected style: Direct.\nLead with the answer or action. '
    + 'Avoid defensive language, self-protective disclaimers, unnecessary caveats.\n</chat-style>';
const PROMPT = `${STYLE_BLOCK}\n\nFix stale restart after the queue reloads`;

let dir: string;
let dbPath: string;
const stores: SqliteProcessStore[] = [];

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-hidden-blocks-'));
    dbPath = path.join(dir, 'processes.db');
});

afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

function open(): SqliteProcessStore {
    const store = new SqliteProcessStore({ dbPath });
    stores.push(store);
    return store;
}

async function addChat(store: SqliteProcessStore, id: string, turns: Array<['user' | 'assistant', string]>) {
    await store.addProcess({
        id, type: 'chat', status: 'completed', promptPreview: id,
        startTime: new Date('2026-12-14T00:00:00Z'),
        metadata: { type: 'chat', workspaceId: 'ws' },
    });
    for (const [role, content] of turns) {
        await store.appendConversationTurn(id, turnIndex => ({
            turnIndex, role, content, timestamp: new Date('2026-12-14T00:00:00Z'), timeline: [],
        }));
    }
}

const unmark = (snippet: string) => snippet.replace(/<\/?mark>/g, '');

describe('SqliteProcessStore search — injected prompt blocks', () => {
    it('shows the visible prompt in the snippet and never matches hidden-only words', async () => {
        const store = open();
        await addChat(store, 'styled', [['user', PROMPT], ['assistant', 'Restarted the queue.']]);

        const page = await store.searchConversations('Fix stale restart');
        expect(page.total).toBe(1);
        expect(page.results[0]).toMatchObject({ processId: 'styled', turnIndex: 0, role: 'user' });
        expect(page.results[0].snippet)
            .toBe('<mark>Fix</mark> <mark>stale</mark> <mark>restart</mark> after the queue reloads');
        expect(unmark(page.results[0].snippet)).toBe(visiblePromptText(PROMPT));

        for (const hiddenOnly of ['defensive', 'disclaimers', 'caveats', 'Selected style', 'chat-style']) {
            expect((await store.searchConversations(hiddenOnly)).total, hiddenOnly).toBe(0);
        }
    });

    it.each(INJECTED_PROMPT_BLOCK_TAGS.map(tag => [tag]))('strips a leading <%s> block like visiblePromptText', async tag => {
        const store = open();
        const content = `<${tag}>\nhiddenword ${tag}\n</${tag}>\n\n${STYLE_BLOCK}\nvisible request text`;
        await addChat(store, 'chat', [['user', content]]);

        const page = await store.searchConversations('visible request');
        expect(unmark(page.results[0].snippet)).toBe(visiblePromptText(content));
        expect((await store.searchConversations('hiddenword')).total).toBe(0);
    });

    it('does not match or snippet the Ralph question-format template, but still finds the goal', async () => {
        const store = open();
        const prompt = '<coc-ralph-instructions>\nEmit RALPH_NEEDS_INPUT only for a critical blocker. Include options for select.\n'
            + '</coc-ralph-instructions>\n\n<goal>\nFix stale restart options\n</goal>';
        await addChat(store, 'ralph', [['user', prompt]]);

        expect((await store.searchConversations('RALPH_NEEDS_INPUT')).total).toBe(0);
        const page = await store.searchConversations('restart options');
        expect(page.total).toBe(1);
        expect(unmark(page.results[0].snippet)).toBe('<goal>\nFix stale restart options\n</goal>');
    });

    it('keeps real user text and assistant text searchable', async () => {
        const store = open();
        await addChat(store, 'chat', [
            ['user', `${STYLE_BLOCK}\nWhy does <chat-style> show up? Avoid caveats please.`],
            ['assistant', 'The <chat-style> block says to avoid defensive language.'],
            ['user', 'plain follow-up about disclaimers'],
        ]);

        const hits = async (query: string) =>
            (await store.searchConversations(query)).results.map(hit => hit.turnIndex).sort();
        expect(await hits('caveats')).toEqual([0]);
        expect(await hits('defensive')).toEqual([1]);
        expect(await hits('disclaimers')).toEqual([2]);
    });

    it('reindexes turns a v43 database indexed with their hidden blocks', async () => {
        const store = open();
        await addChat(store, 'old', [['user', PROMPT]]);
        // Put the database back to v43: its triggers indexed the raw stored turn.
        store.getDatabase().exec(`
            DROP TRIGGER conversation_search_ai;
            DROP TRIGGER conversation_search_au;
            CREATE TRIGGER conversation_search_ai AFTER INSERT ON conversation_turns BEGIN
                INSERT INTO conversation_search(rowid, content) VALUES (new.id, new.content);
            END;
            CREATE TRIGGER conversation_search_au AFTER UPDATE OF content ON conversation_turns BEGIN
                DELETE FROM conversation_search WHERE rowid = old.id;
                INSERT INTO conversation_search(rowid, content) VALUES (new.id, new.content);
            END;
            DELETE FROM conversation_search;
            INSERT INTO conversation_search(rowid, content) SELECT id, content FROM conversation_turns;
            PRAGMA user_version = 43;
        `);
        expect((await store.searchConversations('defensive')).total).toBe(1);
        store.close();
        stores.splice(stores.indexOf(store), 1);

        const reopened = open();
        expect((await reopened.searchConversations('defensive')).total).toBe(0);
        const page = await reopened.searchConversations('stale');
        expect(unmark(page.results[0].snippet)).toBe(visiblePromptText(PROMPT));

        await addChat(reopened, 'new', [['user', `${STYLE_BLOCK}\nanother stale prompt`]]);
        expect((await reopened.searchConversations('stale')).total).toBe(2);
        expect((await reopened.searchConversations('defensive')).total).toBe(0);
    });
});
