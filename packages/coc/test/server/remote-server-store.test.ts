import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { RemoteServerStore } from '../../src/server/servers/remote-server-store';

describe('RemoteServerStore', () => {
    let dataDir: string;
    let db: SqliteProcessStore;
    let store: RemoteServerStore;
    const legacyFile = () => path.join(dataDir, 'remote-servers.json');

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-server-store-'));
        db = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        store = new RemoteServerStore(db.getDatabase(), dataDir);
    });

    afterEach(() => {
        db.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('creates, lists, updates, and deletes URL entries', () => {
        const created = store.create({ kind: 'url', label: 'Lab', url: ' http://127.0.0.1:4000/// ' });
        expect(created.kind).toBe('url');
        expect(created.label).toBe('Lab');
        expect(created.url).toBe('http://127.0.0.1:4000');
        expect(created.updatedAt).toBe(created.addedAt);

        const updated = store.update(created.id, { label: 'Lab 2', url: 'https://box.example.com/' });
        expect(updated).toMatchObject({ kind: 'url', label: 'Lab 2', url: 'https://box.example.com' });
        expect(updated.addedAt).toBe(created.addedAt);
        expect(updated.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);

        expect(store.list()).toHaveLength(1);
        expect(store.remove(created.id)?.id).toBe(created.id);
        expect(store.list()).toEqual([]);
    });

    it('creates, lists, updates, and deletes DevTunnel entries', () => {
        const created = store.create({ kind: 'devtunnel', label: 'VM', tunnelId: 'my-remote-coc' });
        expect(created).toMatchObject({ kind: 'devtunnel', label: 'VM', tunnelId: 'my-remote-coc' });

        const updated = store.update(created.id, { label: 'VM 2', tunnelId: 'my-remote-coc-2' });
        expect(updated).toMatchObject({ kind: 'devtunnel', label: 'VM 2', tunnelId: 'my-remote-coc-2' });

        expect(store.list()).toHaveLength(1);
        expect(store.remove(created.id)?.id).toBe(created.id);
        expect(store.list()).toEqual([]);
    });

    it('creates, lists, updates, and deletes SSH entries', () => {
        const created = store.create({ kind: 'ssh', label: 'Dev VM', host: 'ubuntu-arm', localPort: 4000 });
        expect(created).toMatchObject({ kind: 'ssh', label: 'Dev VM', host: 'ubuntu-arm', localPort: 4000 });
        expect(created.updatedAt).toBe(created.addedAt);

        const updated = store.update(created.id, { label: 'Dev VM 2', host: 'ubuntu-x86', localPort: 5000 });
        expect(updated).toMatchObject({ kind: 'ssh', label: 'Dev VM 2', host: 'ubuntu-x86', localPort: 5000 });
        expect(updated.addedAt).toBe(created.addedAt);
        expect(updated.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);

        expect(store.list()).toHaveLength(1);
        expect(store.remove(created.id)?.id).toBe(created.id);
        expect(store.list()).toEqual([]);
    });

    it('rejects invalid URL and DevTunnel inputs', () => {
        expect(() => store.create({ kind: 'url', label: 'Bad', url: 'ftp://example.com' })).toThrow(/http or https/);
        expect(() => store.create({ kind: 'devtunnel', label: 'Bad', tunnelId: '../bad' })).toThrow(/tunnelId/);
        expect(() => store.create({ kind: 'url', label: '', url: 'http://example.com' })).toThrow(/label/);
    });

    it('rejects invalid SSH inputs', () => {
        expect(() => store.create({ kind: 'ssh', label: 'Bad', host: '', localPort: 4000 })).toThrow(/host/);
        expect(() => store.create({ kind: 'ssh', label: 'Bad', host: 'myhost', localPort: 0 })).toThrow(/localPort/);
        expect(() => store.create({ kind: 'ssh', label: 'Bad', host: 'myhost', localPort: 65536 })).toThrow(/localPort/);
        expect(() => store.create({ kind: 'ssh', label: 'Bad', host: 'myhost', localPort: 1.5 })).toThrow(/localPort/);
    });    it('persists entries in the database across store instances', () => {
        const created = store.create({ kind: 'url', label: 'A', url: 'http://a.example.com' });
        const ssh = store.create({ kind: 'ssh', label: 'Arm Box', host: 'ubuntu-arm', localPort: 4000 });
        const reloaded = new RemoteServerStore(db.getDatabase(), dataDir);
        expect(reloaded.list()).toHaveLength(2);
        expect(reloaded.list()).toEqual(expect.arrayContaining([created, ssh]));
        expect(reloaded.get(ssh.id)).toEqual(ssh);
        expect(fs.existsSync(legacyFile())).toBe(false);
    });

    it('lists entries oldest first', () => {
        const now = vi.spyOn(Date, 'now');
        now.mockReturnValue(2000);
        const newer = store.create({ kind: 'url', label: 'Newer', url: 'http://b.example.com' });
        now.mockReturnValue(1000);
        const older = store.create({ kind: 'url', label: 'Older', url: 'http://a.example.com' });
        now.mockRestore();
        expect(store.list().map(s => s.id)).toEqual([older.id, newer.id]);
    });

    it('throws when updating an unknown entry and returns undefined when removing one', () => {
        expect(() => store.update('missing', { label: 'X' })).toThrow(/not found/);
        expect(store.remove('missing')).toBeUndefined();
    });

    it('imports a legacy remote-servers.json once, drops invalid entries, and deletes the file', () => {
        fs.writeFileSync(legacyFile(), JSON.stringify([
            { id: 'a', kind: 'url', label: 'A', url: 'http://a.example.com/', addedAt: 1, updatedAt: 2 },
            { id: 'b', kind: 'ssh', label: 'B', host: 'box', localPort: 4000, addedAt: 3, updatedAt: 3 },
            { id: 'bad-url', kind: 'url', label: 'Bad', url: 'ftp://nope' },
            { id: 'unknown-kind', kind: 'carrier-pigeon', label: 'C' },
            'not an object',
        ]));
        const fresh = new RemoteServerStore(db.getDatabase(), dataDir);
        expect(fresh.list()).toEqual([
            { id: 'a', kind: 'url', label: 'A', url: 'http://a.example.com', addedAt: 1, updatedAt: 2 },
            { id: 'b', kind: 'ssh', label: 'B', host: 'box', localPort: 4000, addedAt: 3, updatedAt: 3 },
        ]);
        expect(fs.existsSync(legacyFile())).toBe(false);
    });

    it('leaves an unreadable legacy file in place', () => {
        fs.writeFileSync(legacyFile(), '{ not json');
        const fresh = new RemoteServerStore(db.getDatabase(), dataDir);
        expect(fresh.list()).toEqual([]);
        expect(fs.existsSync(legacyFile())).toBe(true);
    });
});
