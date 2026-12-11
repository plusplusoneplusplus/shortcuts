import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    ChatPadStore,
    MAX_PAD_KEY_LENGTH,
    MAX_PAD_VALUE_LENGTH,
    PadValidationError,
    normalizePadKey,
} from '../../../src/server/pad/pad-store';
import { createTestDatabase } from '../../helpers/test-database';

const WS = 'ws-pad';
const PID = 'queue_proc-1';

describe('ChatPadStore', () => {
    let dataDir: string;
    let store: ChatPadStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pad-store-'));
        store = new ChatPadStore(createTestDatabase(), dataDir);
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('returns an empty pad when none exists', () => {
        expect(store.getPad(WS, PID)).toEqual({ rows: [], note: '', revision: 0 });
    });

    it('adds rows at the end and bumps the revision on every write', () => {
        const a = store.setValue(WS, PID, 'Account', 'contoso');
        expect(a.action).toBe('added');
        expect(a.pad.revision).toBe(1);
        const b = store.setValue(WS, PID, 'Region', 'westus2');
        expect(b.pad.revision).toBe(2);
        const pad = store.getPad(WS, PID);
        expect(pad.rows.map(r => [r.key, r.value, r.updatedBy])).toEqual([
            ['Account', 'contoso', 'ai'],
            ['Region', 'westus2', 'ai'],
        ]);
        expect(pad.revision).toBe(2);
        expect(pad.rows[0].id).toMatch(/^[0-9a-f]+$/);
    });

    it('stores the pad in the database, not as a file', () => {
        store.setValue(WS, PID, 'Account', 'contoso');
        expect(fs.existsSync(path.join(dataDir, 'repos', WS, 'chat-pads'))).toBe(false);
    });

    it('imports a legacy pad file on first read and deletes it', () => {
        const dir = path.join(dataDir, 'repos', WS, 'chat-pads');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${encodeURIComponent(PID)}.json`);
        const legacy = {
            rows: [{ id: 'abc', key: 'Account', value: 'contoso', updatedAt: '2026-01-01T00:00:00Z', updatedBy: 'user' }],
            note: 'n',
            revision: 4,
        };
        fs.writeFileSync(file, JSON.stringify(legacy));
        expect(store.getPad(WS, PID)).toEqual(legacy);
        expect(fs.existsSync(file)).toBe(false);
        expect(store.setValue(WS, PID, 'Region', 'westus2').pad.revision).toBe(5);
        expect(store.getPad(WS, PID).rows.map(r => r.key)).toEqual(['Account', 'Region']);
    });

    it('ignores an unreadable legacy pad file', () => {
        const dir = path.join(dataDir, 'repos', WS, 'chat-pads');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${encodeURIComponent(PID)}.json`), '{not json');
        expect(store.getPad(WS, PID)).toEqual({ rows: [], note: '', revision: 0 });
    });

    it('keeps pads separate per workspace and per process', () => {
        store.setValue(WS, PID, 'Account', 'a');
        store.setValue('other-ws', PID, 'Account', 'b');
        store.setValue(WS, 'proc-2', 'Account', 'c');
        expect(store.getPad(WS, PID).rows[0].value).toBe('a');
        expect(store.getPad('other-ws', PID).rows[0].value).toBe('b');
        expect(store.getPad(WS, 'proc-2').rows[0].value).toBe('c');
    });

    it('matches keys loosely and keeps the first label', () => {
        store.setValue(WS, PID, 'Request ID', 'r-1');
        const second = store.setValue(WS, PID, 'request_id', 'r-2');
        expect(second.action).toBe('updated');
        store.setValue(WS, PID, 'requestId', 'r-3');
        store.setValue(WS, PID, 'REQUEST-ID', 'r-4');
        const pad = store.getPad(WS, PID);
        expect(pad.rows).toHaveLength(1);
        expect(pad.rows[0].key).toBe('Request ID');
        expect(pad.rows[0].value).toBe('r-4');
        expect(normalizePadKey(' Request _ID ')).toBe('requestid');
    });

    it('AI overwrite wins over a user-edited row', () => {
        store.setValue(WS, PID, 'Incident', 'IcM 1');
        const pad = store.getPad(WS, PID);
        const userSave = store.replacePad(WS, PID, {
            rows: [{ id: pad.rows[0].id, key: 'Incident', value: 'IcM 2' }],
            note: '',
            expectedRevision: pad.revision,
        });
        expect(userSave.ok).toBe(true);
        expect(store.getPad(WS, PID).rows[0].updatedBy).toBe('user');

        const ai = store.setValue(WS, PID, 'incident', 'IcM 3');
        expect(ai.row?.value).toBe('IcM 3');
        expect(ai.row?.updatedBy).toBe('ai');
        expect(ai.row?.id).toBe(pad.rows[0].id);
    });

    it('deletes a row when the value is empty', () => {
        store.setValue(WS, PID, 'Account', 'contoso');
        store.setValue(WS, PID, 'Region', 'westus2');
        const res = store.setValue(WS, PID, 'account', '');
        expect(res.action).toBe('deleted');
        expect(res.row?.key).toBe('Account');
        expect(store.getPad(WS, PID).rows.map(r => r.key)).toEqual(['Region']);
        expect(store.getPad(WS, PID).revision).toBe(3);
    });

    it('treats deleting a missing key as a no-op', () => {
        const res = store.setValue(WS, PID, 'Nothing', '');
        expect(res.action).toBe('unchanged');
        expect(store.getPad(WS, PID).revision).toBe(0);
    });

    it('rejects keys and values over the length limits', () => {
        expect(() => store.setValue(WS, PID, 'k'.repeat(MAX_PAD_KEY_LENGTH + 1), 'v')).toThrow(PadValidationError);
        expect(() => store.setValue(WS, PID, 'k', 'v'.repeat(MAX_PAD_VALUE_LENGTH + 1))).toThrow(/exceeds 2000/);
        expect(() => store.setValue(WS, PID, '  _- ', 'v')).toThrow(/must not be empty/);
        expect(store.setValue(WS, PID, 'k'.repeat(MAX_PAD_KEY_LENGTH), 'v'.repeat(MAX_PAD_VALUE_LENGTH)).action).toBe('added');
    });

    it('rejects a stale expectedRevision and returns the current pad', () => {
        store.setValue(WS, PID, 'Account', 'contoso');
        const res = store.replacePad(WS, PID, { rows: [], note: 'x', expectedRevision: 0 });
        expect(res.ok).toBe(false);
        expect(res.pad.revision).toBe(1);
        expect(res.pad.rows).toHaveLength(1);
        expect(store.getPad(WS, PID).note).toBe('');
    });

    it('replaces rows and note, keeping untouched rows as they were', () => {
        store.setValue(WS, PID, 'Account', 'contoso');
        store.setValue(WS, PID, 'Region', 'westus2');
        const before = store.getPad(WS, PID);
        const res = store.replacePad(WS, PID, {
            rows: [
                { id: before.rows[1].id, key: 'Region', value: 'westus2' },
                { key: 'Time', value: '10:00Z' },
            ],
            note: 'paged at 9:58',
            expectedRevision: before.revision,
        });
        expect(res.ok).toBe(true);
        const after = store.getPad(WS, PID);
        expect(after.revision).toBe(3);
        expect(after.note).toBe('paged at 9:58');
        expect(after.rows[0]).toEqual(before.rows[1]);
        expect(after.rows[1]).toMatchObject({ key: 'Time', value: '10:00Z', updatedBy: 'user' });
    });

    it('rejects duplicate keys and oversized input on replace', () => {
        expect(() => store.replacePad(WS, PID, {
            rows: [{ key: 'Request ID', value: 'a' }, { key: 'request_id', value: 'b' }],
            note: '',
            expectedRevision: 0,
        })).toThrow(/duplicate key/);
        expect(() => store.replacePad(WS, PID, {
            rows: [{ key: 'k', value: 'v'.repeat(MAX_PAD_VALUE_LENGTH + 1) }],
            note: '',
            expectedRevision: 0,
        })).toThrow(PadValidationError);
        expect(store.getPad(WS, PID).revision).toBe(0);
    });

    it('deletes the pad with its chat', () => {
        store.setValue(WS, PID, 'Account', 'contoso');
        store.setValue(WS, 'proc-keep', 'Account', 'keep');
        store.deletePad(WS, PID);
        expect(store.getPad(WS, PID)).toEqual({ rows: [], note: '', revision: 0 });
        expect(store.getPad(WS, 'proc-keep').rows).toHaveLength(1);
        expect(() => store.deletePad(WS, 'never-existed')).not.toThrow();
    });

    it('accepts process ids with path characters', () => {
        store.setValue(WS, '../escape', 'k', 'v');
        expect(fs.existsSync(path.join(dataDir, 'repos', WS, 'escape.json'))).toBe(false);
        expect(store.getPad(WS, '../escape').rows).toHaveLength(1);
    });

    it('deletes a legacy pad file with the pad', () => {
        const dir = path.join(dataDir, 'repos', WS, 'chat-pads');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${encodeURIComponent('legacy-only')}.json`);
        fs.writeFileSync(file, JSON.stringify({ rows: [], note: 'x', revision: 1 }));
        store.deletePad(WS, 'legacy-only');
        expect(fs.existsSync(file)).toBe(false);
        expect(store.getPad(WS, 'legacy-only').revision).toBe(0);
    });
});
