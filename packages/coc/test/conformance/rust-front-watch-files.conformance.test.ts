/**
 * The `files` and `projects` targets of EventService.Watch, which coc-server
 * follows, are the same directly and through Node, byte for byte and in the
 * same order.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { JsonValue } from '@bufbuild/protobuf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { expectLogged, loggedUpdates } from './answer-log';
import { openBoth, until, type Stream, type Transport } from './front-streams';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const TRANSPORTS: Transport[] = ['json', 'proto', 'gzip', 'socket'];

/** Past the time in which changes gather, so the next one starts a new round. */
const nextRound = () => new Promise(resolve => setTimeout(resolve, 1_500));

describe.skipIf(rustFrontUnavailable())('files and projects watched in the Rust front', () => {
    let front: RustFront;
    const projects = () => createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_EVENT_SERVICE: 'server' });
    }, 180_000);
    afterAll(() => front?.close());

    /** Without the heartbeats, whose times differ. */
    const events = (stream: Stream) => stream.sent.filter(message => !/"heartbeat":true|^0 5801$/.test(message));

    async function open(transport: Transport, target: { [target: string]: JsonValue }) {
        const streams = await openBoth(front.url, transport, { subscriptions: [{ id: 'w', ...target }] });
        const synced = (message: string) => transport === 'proto' ? message.endsWith('5001') : message.includes('"synced":true');
        await until('the first events', () => streams.every(s => s.sent.some(synced)));
        const same = (what: string) => expect(events(streams[0]), what).toEqual(events(streams[1]));
        same('the first events');
        return {
            streams,
            async change(what: string, run: () => unknown) {
                await nextRound();
                const before = streams.map(s => events(s).length);
                await run();
                await until(what, () => streams.every((s, i) => events(s).length > before[i]));
                await nextRound();
                same(what);
            },
            close: () => streams.forEach(s => s.close()),
        };
    }

    it.each(TRANSPORTS)('sends the same file changes, also after a reconnect (%s)', async transport => {
        const root = fs.mkdtempSync(path.join(front.dataDir, 'watched-'));
        const at = (...parts: string[]) => path.join(root, ...parts);
        for (const dir of ['src', 'node_modules', 'out']) {fs.mkdirSync(at(dir));}
        fs.writeFileSync(at('.gitignore'), 'out/\n');
        const { repo } = await projects().createRepo({ rootPath: root, name: `Watched ${transport}` });
        for (const round of ['first', 'reconnected']) {
            const watched = await open(transport, { files: { repoId: repo!.id } });
            await watched.change('new files in two folders', () => {
                fs.writeFileSync(at('src', `${round}.ts`), '');
                fs.writeFileSync(at(`${round}.md`), '');
            });
            await watched.change('a new folder', () => fs.mkdirSync(at(`dir-${round}`)));
            const before = watched.streams.map(s => events(s).length);
            fs.writeFileSync(at('node_modules', round), '');
            fs.writeFileSync(at('out', round), '');
            await nextRound();
            expect(watched.streams.map(s => events(s).length), 'ignored files').toEqual(before);
            if (transport === 'json') {expectLogged(loggedUpdates(events(watched.streams[0])));}
            watched.close();
        }
        expect(front.log()).toContain('first files watched here');
    }, 60_000);

    it.each(TRANSPORTS)('ends a subscription to a repo it can\'t watch with the same error (%s)', async transport => {
        for (const repoId of ['', 'no-such-repo']) {
            const streams = await openBoth(front.url, transport, { subscriptions: [{ id: 'w', files: { repoId } }] });
            await Promise.all(streams.map(s => s.ended));
            expect(events(streams[0]), repoId).toEqual(events(streams[1]));
            expect(events(streams[0])[0], repoId).toMatch(transport === 'proto' ? /^0 / : /"ended":\{"code":"(invalid_argument|unavailable)"/);
        }
    }, 30_000);

    it('waits for the folder of a repo that is gone', async () => {
        const gone = fs.mkdtempSync(path.join(front.dataDir, 'gone-'));
        const { repo } = await projects().createRepo({ rootPath: gone, name: 'Gone' });
        fs.rmSync(gone, { recursive: true });
        const watched = await open('json', { files: { repoId: repo!.id } });
        await watched.change('the folder is back', () => fs.mkdirSync(gone));
        watched.close();
    }, 60_000);

    it.each(TRANSPORTS)('sends the same projects and their changes, also after a reconnect (%s)', async transport => {
        const { project } = await projects().createProject({ name: `Followed ${transport}` });
        await projects().createProject({ name: `Another ${transport}`, icon: 'rocket' });
        const id = project!.id;
        for (const round of ['first', 'reconnected']) {
            const listed = await open(transport, { projects: {} });
            const all = await open(transport, { projects: { includeArchived: true } });
            await listed.change('a new name', () => projects().updateProject({ project: { id, name: `${round} ${transport}` }, updateMask: { paths: ['name'] } }));
            await listed.change('a pin', () => projects().updateProject({ project: { id, pinned: round === 'first' }, updateMask: { paths: ['pinned'] } }));
            const archive = (archivedAt?: { seconds: bigint }) => projects().updateProject({ project: { id, archivedAt }, updateMask: { paths: ['archived_at'] } });
            await listed.change('an archived project, which leaves', () => archive({ seconds: 1_700_000_000n }));
            await listed.change('one that comes back', () => archive());
            expect(events(all.streams[0]), 'with the archived ones').toEqual(events(all.streams[1]));
            if (transport === 'json') {expectLogged([listed, all].map(({ streams }) => loggedUpdates(events(streams[0]))));}
            listed.close();
            all.close();
        }
        const deleted = await open(transport, { projects: {} });
        await deleted.change('a deleted project', () => projects().deleteProject({ id }));
        deleted.close();
        expect(front.log()).toContain('first project list followed here');
    }, 90_000);
});
