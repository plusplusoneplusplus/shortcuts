import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { RemoteServerStore } from '../../src/server/servers/remote-server-store';
import { DocumentCollection } from '../../src/server/storage/document-collection';
import { THREAD_RESULT_PREFIX } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../../src/server/logging/server-logger';

describe('RemoteServerStore', () => {
    let dataDir: string;
    let db: SqliteProcessStore;
    let store: RemoteServerStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-server-store-'));
        db = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        store = new RemoteServerStore(db.getDatabase());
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
        const reloaded = new RemoteServerStore(db.getDatabase());
        expect(reloaded.list()).toHaveLength(2);
        expect(reloaded.list()).toEqual(expect.arrayContaining([created, ssh]));
        expect(reloaded.get(ssh.id)).toEqual(ssh);
    });

    it('recovers a pre-upgrade identity from matching stored thread reports', () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T00:00:00Z'));
        const server = store.create({ kind: 'ssh', label: 'Remote', host: 'remote', localPort: 52001 });
        now.mockRestore();
        const database = db.getDatabase();
        const links = new DocumentCollection(database, 'remote-project-chats');
        links.put('project', 'thread', {
            id: 'thread', serverId: server.id, projectId: 'project', parentProcessId: 'parent',
            workspaceId: 'workspace', processId: 'child',
        });
        database.prepare("INSERT INTO processes (id, workspace_id, status, start_time) VALUES (?, ?, ?, ?)")
            .run('parent', 'project', 'completed', '2026-12-01T00:00:00Z');
        const insert = database.prepare("INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, relay_request_id) VALUES (?, ?, ?, ?, ?, ?)");
        const report = (identity: string) => `${THREAD_RESULT_PREFIX}\n${JSON.stringify({
            thread: { threadId: 'thread', workspaceId: 'workspace', processId: 'child', serverIdentity: identity },
        })}`;
        insert.run('parent', 0, 'user', report('trusted'), '2026-12-20T00:00:00Z', `thread-report-${'a'.repeat(64)}`);

        const migrated = new RemoteServerStore(database);
        expect(migrated.get(server.id)).toMatchObject({ expectedIdentity: 'trusted' });
        expect(new RemoteServerStore(database).get(server.id)).toMatchObject({ expectedIdentity: 'trusted' });

        // A changed endpoint must not inherit the previous binding.
        expect(migrated.update(server.id, { localPort: 52002 })).not.toHaveProperty('expectedIdentity', 'trusted');
    });

    it.each(['missing', 'conflicting', 'conflicting after regression', 'only after regression'] as const)(
        'does not recover an identity when evidence is %s', evidence => {
            const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T00:00:00Z'));
            const server = store.create({ kind: 'ssh', label: 'Remote', host: 'remote', localPort: 52001 });
            now.mockRestore();
            const database = db.getDatabase();
            new DocumentCollection(database, 'remote-project-chats').put('project', 'thread', {
                id: 'thread', serverId: server.id, projectId: 'project', parentProcessId: 'parent',
                workspaceId: 'workspace', processId: 'child',
            });
            database.prepare("INSERT INTO processes (id, workspace_id, status, start_time) VALUES (?, ?, ?, ?)")
                .run('parent', 'project', 'completed', '2026-12-01T00:00:00Z');
            const insert = database.prepare("INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, relay_request_id) VALUES (?, ?, ?, ?, ?, ?)");
            const add = (index: number, identity: string, timestamp: string) => insert.run(
                'parent', index, 'user', `${THREAD_RESULT_PREFIX}\n${JSON.stringify({
                    thread: { threadId: 'thread', workspaceId: 'workspace', processId: 'child', serverIdentity: identity },
                })}`, timestamp, `thread-report-${String(index).repeat(64)}`,
            );
            if (evidence === 'conflicting' || evidence === 'conflicting after regression') {
                add(0, 'first', '2026-12-20T00:00:00Z');
                add(1, 'second', evidence === 'conflicting' ? '2026-12-21T00:00:00Z' : '2026-12-22T07:00:00Z');
            }
            if (evidence === 'only after regression') add(0, 'untrusted', '2026-12-22T07:00:00Z');
            expect(new RemoteServerStore(database).get(server.id)).not.toHaveProperty('expectedIdentity');
        },
    );

    it.each(['malformed document', 'missing conversation_turns'] as const)(
        'continues without seeding if migration finds a %s', problem => {
            const server = store.create({ kind: 'ssh', label: 'Remote', host: 'remote', localPort: 52001 });
            const database = db.getDatabase();
            if (problem === 'malformed document') {
                database.prepare("INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)")
                    .run('remote-project-chats', 'project', 'broken', '{', 0);
            } else {
                new DocumentCollection(database, 'remote-project-chats').put('project', 'thread', {
                    id: 'thread', serverId: server.id, projectId: 'project', parentProcessId: 'parent',
                    workspaceId: 'workspace', processId: 'child',
                });
                database.exec('DROP TABLE conversation_turns');
            }
            const warn = vi.spyOn(getServerLogger(), 'warn');
            try {
                const reloaded = new RemoteServerStore(database);
                expect(reloaded.get(server.id)).not.toHaveProperty('expectedIdentity');
                expect(warn).toHaveBeenCalledWith(
                    expect.objectContaining({ error: expect.anything() }),
                    'Could not recover legacy SSH server identities',
                );
            } finally {
                warn.mockRestore();
            }
        },
    );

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
});
