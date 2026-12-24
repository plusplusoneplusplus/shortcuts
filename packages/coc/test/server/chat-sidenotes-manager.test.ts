import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    ChatSideNotesManager,
    buildSideNoteLabel,
    fingerprintSelection,
    threadTurns,
} from '@plusplusoneplusplus/coc-native';

describe('ChatSideNotesManager', () => {
    let dataDir: string;
    let manager: ChatSideNotesManager;
    const wsId = 'ws-test';
    const processId = 'queue_abc-123';

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sidenotes-'));
        manager = new ChatSideNotesManager(dataDir);
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    function baseNote(overrides: Record<string, unknown> = {}) {
        return {
            turnIndex: 2,
            anchor: {
                selectedText: 'Daly formula',
                contextBefore: 'the ',
                contextAfter: ' explains',
                fingerprint: fingerprintSelection('Daly formula'),
            },
            answer: 'A metric formula.',
            label: buildSideNoteLabel('Daly formula'),
            ...overrides,
        } as any;
    }

    it('stores files under the repo-scoped chat-sidenotes directory', async () => {
        await manager.add(wsId, processId, baseNote());
        const dir = path.join(dataDir, 'repos', wsId, 'chat-sidenotes');
        expect(fs.existsSync(dir)).toBe(true);
        const files = fs.readdirSync(dir);
        expect(files).toHaveLength(1);
        expect(files[0]).toMatch(/\.json$/);
    });

    it('isolates side-notes per process', async () => {
        await manager.add(wsId, 'proc-a', baseNote({ answer: 'A' }));
        await manager.add(wsId, 'proc-b', baseNote({ answer: 'B' }));
        expect(await manager.list(wsId, 'proc-a')).toHaveLength(1);
        expect((await manager.list(wsId, 'proc-b'))[0].answer).toBe('B');
    });

    it('tolerates a corrupted storage file', async () => {
        await manager.add(wsId, processId, baseNote());
        const dir = path.join(dataDir, 'repos', wsId, 'chat-sidenotes');
        const file = path.join(dir, fs.readdirSync(dir)[0]);
        fs.writeFileSync(file, '{ not json', 'utf8');
        expect(await manager.list(wsId, processId)).toEqual([]);
    });
});

describe('threadTurns', () => {
    const note = (overrides: Record<string, unknown>) => ({
        id: 'n1', processId: 'p1', turnIndex: 0,
        anchor: { selectedText: 's', contextBefore: '', contextAfter: '', fingerprint: '' },
        answer: 'one-shot answer', label: 's', createdAt: '',
        ...overrides,
    }) as any;

    it('synthesizes turn 0 for a note written before follow-ups existed', () => {
        expect(threadTurns(note({ question: 'why?' }))).toEqual([
            { question: 'why?', answer: 'one-shot answer' },
        ]);
    });

    it('treats an empty turns array as no thread', () => {
        expect(threadTurns(note({ turns: [] }))).toHaveLength(1);
    });

    it('returns the persisted thread when present', () => {
        const turns = [{ answer: 'a' }, { question: 'q', answer: 'b' }];
        expect(threadTurns(note({ turns }))).toEqual(turns);
    });
});
