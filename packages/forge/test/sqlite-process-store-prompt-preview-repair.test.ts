/**
 * Chats saved before previews dropped injected blocks kept a `promptPreview`
 * that was only the start of the hidden style block. Every such untitled chat
 * showed "Untitled chat". Opening the store rebuilds those previews once from
 * the full prompt.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { SqliteProcessStore, type AIProcess } from '../src/index';

const STYLE_BLOCK = '<chat-style>\nSelected style: Direct.\nLead with the answer or action, then only what the user needs.\n</chat-style>';
const MODE_BLOCK = '<coc-chat-mode>\nread-only\n</coc-chat-mode>';
/** What the old runner stored: the first 77 characters of the styled prompt. */
const oldPreview = (fullPrompt: string) => fullPrompt.substring(0, 77) + '...';

let tmpDir: string;
let dbPath: string;

function chat(id: string, fullPrompt: string, overrides: Partial<AIProcess> = {}): AIProcess {
    return {
        id,
        type: 'chat',
        promptPreview: oldPreview(fullPrompt),
        fullPrompt,
        status: 'cancelled',
        startTime: new Date('2026-12-01T00:00:00Z'),
        metadata: { type: 'chat', workspaceId: 'ws-test' },
        ...overrides,
    };
}

async function seed(processes: AIProcess[]): Promise<void> {
    const store = new SqliteProcessStore({ dbPath });
    for (const p of processes) await store.addProcess(p);
    store.close();
}

beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'preview-repair-test-'));
    dbPath = path.join(tmpDir, 'test.db');
});

afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('SqliteProcessStore — prompt preview repair', () => {
    it('rebuilds old previews cut inside an injected block from the full prompt', async () => {
        await seed([
            chat('a', `${STYLE_BLOCK}\n\n${MODE_BLOCK}\n\nWhy is the build red on main?`),
            chat('b', `${STYLE_BLOCK}\n\n${'Explain the cache layer in detail '.repeat(4)}`),
        ]);

        const store = new SqliteProcessStore({ dbPath });
        try {
            expect((await store.getProcess('a'))?.promptPreview).toBe('Why is the build red on main?');
            const b = (await store.getProcess('b'))?.promptPreview ?? '';
            expect(b.startsWith('Explain the cache layer')).toBe(true);
            expect(b.length).toBe(80);
            expect(b.endsWith('...')).toBe(true);
            // Summaries feed Recents, so they must see the repaired preview too.
            const { entries } = await store.getProcessSummaries({});
            expect(entries.find(e => e.id === 'a')?.promptPreview).toBe('Why is the build red on main?');
            // The transcript keeps its blocks.
            expect((await store.getProcess('a'))?.fullPrompt?.startsWith(STYLE_BLOCK)).toBe(true);
        } finally {
            store.close();
        }
    });

    it('leaves clean previews, titles and custom titles alone', async () => {
        await seed([
            chat('plain', 'Fix the login bug', { promptPreview: 'Fix the login bug' }),
            chat('quoted', 'Why does <chat-style> show up?', { promptPreview: 'Why does <chat-style> show up?' }),
            chat('titled', `${STYLE_BLOCK}\n\nRename the module`, { title: 'Module rename', customTitle: 'Mine' }),
        ]);

        const store = new SqliteProcessStore({ dbPath });
        try {
            expect((await store.getProcess('plain'))?.promptPreview).toBe('Fix the login bug');
            expect((await store.getProcess('quoted'))?.promptPreview).toBe('Why does <chat-style> show up?');
            const titled = await store.getProcess('titled');
            expect(titled?.title).toBe('Module rename');
            expect(titled?.customTitle).toBe('Mine');
            expect(titled?.promptPreview).toBe('Rename the module');
        } finally {
            store.close();
        }
    });

    it('clears the preview when the prompt had no user text, and stays stable on reopen', async () => {
        await seed([chat('empty', STYLE_BLOCK)]);

        for (let open = 0; open < 2; open++) {
            const store = new SqliteProcessStore({ dbPath });
            try {
                expect((await store.getProcess('empty'))?.promptPreview).toBe('');
            } finally {
                store.close();
            }
        }
    });
});
