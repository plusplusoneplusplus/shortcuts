/**
 * Store owners through the real addon. Owners are read once per process, so
 * the `server` cases run the addon in a child Node process started with
 * `COC_STORE_OWNER_<ID>` set; this process sees the defaults (every store in
 * Node), which is what production runs with until a store moves.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { nativeAddonStatus } from '../src/loader';
import { assertNodeMayOpenStore, STORE_IDS, storeOwner, storeOwners } from '../src/store-owner';

let tmp: string | undefined;
afterEach(() => {
    if (tmp) {fs.rmSync(tmp, { recursive: true, force: true });}
    tmp = undefined;
});

/** What the child saw: each step's outcome, `ok` or the error message. */
function inChild(env: Record<string, string>, notesRoot: string): Record<string, string> {
    const script = `
const addon = require(process.argv[1]);
const out = {};
const step = async (name, fn) => {
    try { await fn(); out[name] = 'ok'; } catch (e) { out[name] = String(e && e.message || e); }
};
(async () => {
    await step('owners', () => { out.ownersList = JSON.stringify(addon.storeOwners()); });
    for (const id of ['notes_index', 'comments', 'schedules', 'accounts', 'teams_chats', 'account_chats', 'teams_connection', 'whatsapp', 'pairings', 'phone_ports', 'web_pages', 'voice', 'sandboxes', 'terminals', 'language_servers', 'page_sockets', 'server_browser', 'canvas_extensions', 'mcp_client', 'mcp_sign_ins', 'tool_scripts', 'agent_catalog', 'chat_skills', 'remote_servers', 'agent_tools', 'logs', 'sqlite', 'git_ops', 'git_status', 'settings', 'queue', 'chat_timers', 'chat_delivery', 'pr_watches', 'schedule_runs', 'projects', 'peer_channel', 'project_replies', 'messaging']) {
        await step('assert:' + id, () => addon.assertNodeMayOpenStore(id));
    }
    await step('notesIndex', () => addon.buildNotesIndex(process.argv[2]));
    await step('pageComments', () => addon.pageCommentsCallJson(process.argv[2], 'list', '{"ws":"w","chat":"c"}'));
    await step('scheduleWrite', () => addon.saveScheduleYaml(process.argv[2] + '/schedules', '{"id":"a","name":"A"}'));
    await step('storedComments', () => {
        const db = new addon.NativeDatabaseHandle(':memory:');
        try { new addon.NativeStoredCommentsHandle(db, false); } finally { db.close(); }
    });
    await step('settings', () => addon.swapSettingsFile(process.argv[2] + '/config.yaml', undefined, ''));
    await step('gitOps', () => new addon.ForgeGitOpsStore(process.argv[2], 10));
    await step('peerChannel', () => new addon.NativePeerChannel(process.argv[2] + '/peer-channel.db', 'here', () => {}, () => {}).close());
    await step('peerChannelInMemory', () => new addon.NativePeerChannel(null, 'here', () => {}, () => {}).close());
    await step('joinNew', () => {
        const db = new addon.NativeDatabaseHandle(':memory:');
        try { addon.initializeProcessDatabase(db); } finally { db.close(); }
    });
    await step('joinUpgraded', () => {
        const db = new addon.NativeDatabaseHandle(':memory:');
        try { db.pragma('user_version = ' + addon.processSchemaInfo().version); addon.initializeProcessDatabase(db); } finally { db.close(); }
    });
    process.stdout.write(JSON.stringify(out));
})();`;
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(childEnv)) {
        if (key.startsWith('COC_STORE_OWNER_')) {delete childEnv[key];}
    }
    const result = spawnSync(process.execPath, ['-e', script, nativeAddonStatus().binaryPath!, notesRoot], {
        env: { ...childEnv, ...env }, encoding: 'utf8', timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
}

function notesRoot(): string {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-store-owner-'));
    fs.writeFileSync(path.join(tmp, 'a.md'), '# hello\n');
    return fs.realpathSync.native(tmp);
}

describe('store owners', () => {
    it('are all node by default, and Node may open every store', () => {
        expect(storeOwners()).toEqual({ notes_index: 'node', comments: 'node', schedules: 'node', accounts: 'node', teams_chats: 'node', account_chats: 'node', teams_connection: 'node', whatsapp: 'node', pairings: 'node', phone_ports: 'node', web_pages: 'node', voice: 'node', sandboxes: 'node', terminals: 'node', language_servers: 'node', page_sockets: 'node', server_browser: 'node', canvas_extensions: 'node', mcp_client: 'node', mcp_sign_ins: 'node', tool_scripts: 'node', agent_catalog: 'node', chat_skills: 'node', remote_servers: 'node', agent_tools: 'node', logs: 'node', sqlite: 'node', git_ops: 'node', git_status: 'node', settings: 'node', queue: 'node', chat_timers: 'node', chat_delivery: 'node', pr_watches: 'node', schedule_runs: 'node', projects: 'node', peer_channel: 'node', project_replies: 'node', messaging: 'node' });
        for (const id of STORE_IDS) {
            expect(storeOwner(id)).toBe('node');
            expect(() => assertNodeMayOpenStore(id)).not.toThrow();
        }
    });

    it('rejects an unknown store id', () => {
        expect(() => assertNodeMayOpenStore('nope' as never)).toThrow(/unknown store id `nope`/);
    });

    it('opens every store in Node when the owners are unset', () => {
        const out = inChild({}, notesRoot());
        expect(JSON.parse(out.ownersList)).toEqual([
            { id: 'notes_index', owner: 'node' }, { id: 'comments', owner: 'node' }, { id: 'schedules', owner: 'node' }, { id: 'accounts', owner: 'node' }, { id: 'teams_chats', owner: 'node' }, { id: 'account_chats', owner: 'node' }, { id: 'teams_connection', owner: 'node' }, { id: 'whatsapp', owner: 'node' }, { id: 'pairings', owner: 'node' }, { id: 'phone_ports', owner: 'node' }, { id: 'web_pages', owner: 'node' }, { id: 'voice', owner: 'node' }, { id: 'sandboxes', owner: 'node' }, { id: 'terminals', owner: 'node' }, { id: 'language_servers', owner: 'node' }, { id: 'page_sockets', owner: 'node' }, { id: 'server_browser', owner: 'node' }, { id: 'canvas_extensions', owner: 'node' }, { id: 'mcp_client', owner: 'node' }, { id: 'mcp_sign_ins', owner: 'node' }, { id: 'tool_scripts', owner: 'node' }, { id: 'agent_catalog', owner: 'node' }, { id: 'chat_skills', owner: 'node' }, { id: 'remote_servers', owner: 'node' }, { id: 'agent_tools', owner: 'node' }, { id: 'logs', owner: 'node' }, { id: 'sqlite', owner: 'node' },
            { id: 'git_ops', owner: 'node' }, { id: 'git_status', owner: 'node' }, { id: 'settings', owner: 'node' }, { id: 'queue', owner: 'node' }, { id: 'chat_timers', owner: 'node' }, { id: 'chat_delivery', owner: 'node' }, { id: 'pr_watches', owner: 'node' }, { id: 'schedule_runs', owner: 'node' }, { id: 'projects', owner: 'node' }, { id: 'peer_channel', owner: 'node' }, { id: 'project_replies', owner: 'node' }, { id: 'messaging', owner: 'node' },
        ]);
        expect(out).toMatchObject({
            'assert:notes_index': 'ok', 'assert:comments': 'ok', 'assert:schedules': 'ok', 'assert:accounts': 'ok', 'assert:teams_chats': 'ok', 'assert:account_chats': 'ok', 'assert:teams_connection': 'ok', 'assert:whatsapp': 'ok', 'assert:pairings': 'ok', 'assert:phone_ports': 'ok', 'assert:web_pages': 'ok', 'assert:voice': 'ok', 'assert:sandboxes': 'ok', 'assert:terminals': 'ok', 'assert:language_servers': 'ok', 'assert:page_sockets': 'ok', 'assert:server_browser': 'ok', 'assert:canvas_extensions': 'ok', 'assert:mcp_client': 'ok', 'assert:tool_scripts': 'ok', 'assert:agent_catalog': 'ok', 'assert:chat_skills': 'ok', 'assert:remote_servers': 'ok', 'assert:agent_tools': 'ok', 'assert:logs': 'ok', 'assert:sqlite': 'ok', notesIndex: 'ok', pageComments: 'ok', scheduleWrite: 'ok', storedComments: 'ok', gitOps: 'ok', settings: 'ok',
        });
    });

    it('refuses to open the notes index in Node when coc-server owns it', () => {
        const out = inChild({ COC_STORE_OWNER_NOTES_INDEX: 'server' }, notesRoot());
        expect(JSON.parse(out.ownersList)).toContainEqual({ id: 'notes_index', owner: 'server' });
        expect(out.notesIndex).toMatch(/store `notes_index` is owned by coc-server \(COC_STORE_OWNER_NOTES_INDEX=server\)/);
        expect(out['assert:notes_index']).toMatch(/owned by coc-server/);
        expect(out).toMatchObject({ 'assert:comments': 'ok', storedComments: 'ok' });
    });

    it('refuses to open the comments store in Node when coc-server owns it', () => {
        const out = inChild({ COC_STORE_OWNER_COMMENTS: 'server' }, notesRoot());
        expect(out['assert:comments']).toMatch(/owned by coc-server/);
        expect(out.pageComments).toMatch(/store `comments` is owned by coc-server \(COC_STORE_OWNER_COMMENTS=server\)/);
        // Task and diff comments are in the SQLite database.
        expect(out).toMatchObject({ 'assert:notes_index': 'ok', notesIndex: 'ok', 'assert:sqlite': 'ok', storedComments: 'ok' });
    });

    it('joins the chat database instead of upgrading it when coc-server owns it', () => {
        const root = notesRoot();
        const joined = inChild({ COC_STORE_OWNER_SQLITE: 'server' }, root);
        expect(joined.joinNew).toMatch(/has schema v0, not v\d+; coc-server upgrades it/);
        expect(joined.joinUpgraded).toBe('ok');
        expect(inChild({}, root).joinNew).toBe('ok');
    });

    it('refuses to open the git operation jobs in Node when coc-server owns them', () => {
        const out = inChild({ COC_STORE_OWNER_GIT_OPS: 'server' }, notesRoot());
        expect(out.gitOps).toMatch(/store `git_ops` is owned by coc-server \(COC_STORE_OWNER_GIT_OPS=server\)/);
        expect(out).toMatchObject({ 'assert:notes_index': 'ok', storedComments: 'ok' });
    });

    it('refuses to open the event channel to other servers in Node when coc-server keeps it', () => {
        const root = notesRoot();
        const out = inChild({ COC_STORE_OWNER_PEER_CHANNEL: 'server' }, root);
        expect(out.peerChannel).toMatch(/store `peer_channel` is owned by coc-server \(COC_STORE_OWNER_PEER_CHANNEL=server\)/);
        expect(fs.existsSync(path.join(root, 'peer-channel.db'))).toBe(false);
        // A channel in memory (tests) has no file to keep apart.
        expect(out).toMatchObject({ peerChannelInMemory: 'ok', 'assert:git_ops': 'ok', gitOps: 'ok' });
    });

    it('refuses to write schedule files in Node when coc-server owns them', () => {
        const out = inChild({ COC_STORE_OWNER_SCHEDULES: 'server' }, notesRoot());
        expect(out['assert:schedules']).toMatch(/owned by coc-server/);
        expect(out.scheduleWrite).toMatch(/store `schedules` is owned by coc-server \(COC_STORE_OWNER_SCHEDULES=server\)/);
        expect(fs.existsSync(path.join(tmp!, 'schedules'))).toBe(false);
        expect(out).toMatchObject({ 'assert:comments': 'ok', pageComments: 'ok', storedComments: 'ok' });
    });

    it('refuses to write the settings files in Node when coc-server owns them', () => {
        const root = notesRoot();
        const out = inChild({ COC_STORE_OWNER_SETTINGS: 'server' }, root);
        expect(out.settings).toMatch(/store `settings` is owned by coc-server \(COC_STORE_OWNER_SETTINGS=server\)/);
        expect(fs.existsSync(path.join(root, 'config.yaml'))).toBe(false);
        expect(out).toMatchObject({ 'assert:git_ops': 'ok', gitOps: 'ok' });
    });

    it('fails loudly on a value that is not an owner', () => {
        const out = inChild({ COC_STORE_OWNER_SQLITE: 'sever' }, notesRoot());
        expect(out.owners).toMatch(/COC_STORE_OWNER_SQLITE="sever" is not a store owner/);
        expect(out.notesIndex).toMatch(/is not a store owner/);
    });
});
