import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { DocumentCollection } from '../../../src/server/storage/document-collection';

interface Doc { name: string; n: number }

describe('DocumentCollection', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;
    let docs: DocumentCollection<Doc>;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-documents-'));
        store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'test.db') });
        docs = new DocumentCollection<Doc>(store.getDatabase(), 'things');
    });
    afterEach(() => {
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('puts, gets, lists by workspace and deletes', () => {
        docs.put('ws1', 'b', { name: 'b', n: 2 });
        docs.put('ws1', 'a', { name: 'a', n: 1 });
        docs.put('ws2', 'a', { name: 'other', n: 9 });
        expect(docs.get('ws1', 'a')).toEqual({ name: 'a', n: 1 });
        expect(docs.list('ws1').map(d => d.name)).toEqual(['a', 'b']);
        expect(docs.delete('ws1', 'a')).toBe(true);
        expect(docs.delete('ws1', 'a')).toBe(false);
        expect(docs.get('ws1', 'a')).toBeUndefined();
        expect(docs.get('ws2', 'a')).toEqual({ name: 'other', n: 9 });
    });

    it('keeps collections apart and replaces on put', () => {
        const others = new DocumentCollection<Doc>(store.getDatabase(), 'others');
        docs.put('ws1', 'a', { name: 'a', n: 1 });
        docs.put('ws1', 'a', { name: 'a', n: 2 });
        expect(docs.list('ws1')).toEqual([{ name: 'a', n: 2 }]);
        expect(others.list('ws1')).toEqual([]);
    });

    it('update reads and writes in one transaction, and undefined deletes', () => {
        docs.put('ws1', 'a', { name: 'a', n: 1 });
        expect(docs.update('ws1', 'a', d => ({ ...d!, n: d!.n + 1 }))).toEqual({ name: 'a', n: 2 });
        expect(docs.update('ws1', 'new', d => d ?? { name: 'new', n: 0 })).toEqual({ name: 'new', n: 0 });
        docs.update('ws1', 'a', () => undefined);
        expect(docs.get('ws1', 'a')).toBeUndefined();
    });

    it('rolls back a failed transaction', () => {
        expect(() => docs.transaction(() => {
            docs.put('ws1', 'a', { name: 'a', n: 1 });
            throw new Error('boom');
        })).toThrow('boom');
        expect(docs.list('ws1')).toEqual([]);
    });

    it('imports a legacy file once, only into an empty workspace, then deletes it', () => {
        const file = path.join(tmpDir, 'legacy.json');
        fs.writeFileSync(file, JSON.stringify([{ name: 'x', n: 1 }]));
        docs.importLegacyFile('ws1', file, raw => (raw as Doc[]).map(d => [d.name, d]));
        expect(docs.list('ws1')).toEqual([{ name: 'x', n: 1 }]);
        expect(fs.existsSync(file)).toBe(false);

        fs.writeFileSync(file, JSON.stringify([{ name: 'y', n: 2 }]));
        docs.importLegacyFile('ws1', file, raw => (raw as Doc[]).map(d => [d.name, d]));
        expect(docs.list('ws1').map(d => d.name)).toEqual(['x']);
    });

    it('leaves an unparseable legacy file in place', () => {
        const file = path.join(tmpDir, 'legacy.json');
        fs.writeFileSync(file, '{not json');
        docs.importLegacyFile('ws1', file, () => []);
        expect(fs.existsSync(file)).toBe(true);
        expect(docs.list('ws1')).toEqual([]);
    });
});
