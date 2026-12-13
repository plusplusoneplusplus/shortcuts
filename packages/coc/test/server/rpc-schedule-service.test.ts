import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ScheduleRunStatus, ScheduleService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { decodeScheduleId, encodeScheduleId, registerScheduleService } from '../../src/server/rpc/schedule-service';

const PROJECT = 'group-app';

describe('Connect RPC: ScheduleService', () => {
    let tmpDir: string;
    let rest: { method: string; url: string; body: unknown }[];
    let schedules: Record<string, { id: string; name: string; target: string; cron: string | null; cronDescription: string | null; status: string; isRunning: boolean; nextRun: string | null }[]>;
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-schedules-'));
        fs.mkdirSync(path.join(tmpDir, 'repos', PROJECT), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'repos', PROJECT, 'group.json'), JSON.stringify({ name: 'App', members: ['ws-app'] }));
        rest = [];
        schedules = {
            [PROJECT]: [{ id: 'digest', name: 'Digest', target: 'Summarize', cron: '0 9 * * *', cronDescription: 'At 09:00', status: 'active', isRunning: false, nextRun: '2026-12-14T09:00:00Z' }],
            'ws-app': [{ id: 'deps', name: 'Deps', target: 'Update deps', cron: null, cronDescription: null, status: 'paused', isRunning: false, nextRun: null }],
            'ws-other': [{ id: 'other', name: 'Other', target: 'x', cron: '* * * * *', cronDescription: 'Every minute', status: 'active', isRunning: true, nextRun: null }],
        };
        restServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', () => {
                rest.push({ method: req.method ?? '', url: req.url ?? '', body: body ? JSON.parse(body) : undefined });
                const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
                const m = /^\/api\/workspaces\/([^/]+)\/schedules(?:\/([^/]+))?(?:\/(history|run))?$/.exec(req.url ?? '');
                const ws = m ? decodeURIComponent(m[1]) : '';
                const entry = m?.[2] ? schedules[ws]?.find(s => s.id === decodeURIComponent(m[2])) : undefined;
                if (!m) {return send(404, { error: 'nope' });}
                if (!m[2]) {return send(200, { schedules: schedules[ws] ?? [] });}
                if (!entry) {return send(404, { error: 'Schedule not found' });}
                if (m[3] === 'history') {
                    return send(200, { history: ws === 'ws-app' ? [{ status: 'failed', startedAt: '2026-12-12T03:00:00Z', completedAt: '2026-12-12T03:01:00Z', error: 'Build failed', processId: 'p9' }] : [] });
                }
                if (m[3] === 'run') {
                    entry.isRunning = true;
                    return send(200, { run: { status: 'running', startedAt: '2026-12-13T04:00:00Z', processId: 'p10' } });
                }
                if (req.method === 'PATCH') {
                    entry.status = JSON.parse(body).status;
                    return send(200, { schedule: entry });
                }
                return send(404, { error: 'nope' });
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
        const store = { getWorkspaces: async () => ['ws-app', 'ws-other', PROJECT].map(id => ({ id, name: id, rootPath: `/tmp/${id}` })) };
        const handleRpc = createRpcHandler(router => registerScheduleService(router, { dataDir: tmpDir, store: store as never, getLocalBaseUrl: () => restUrl }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const server of [rpcServer, restServer]) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const client = () => createCocClient(ScheduleService, createCocTransport({ baseUrl }));

    it('round-trips schedule ids and rejects bad ones', () => {
        expect(decodeScheduleId(encodeScheduleId('ws', 's1'))).toEqual({ workspaceId: 'ws', scheduleId: 's1' });
        expect(() => decodeScheduleId('junk')).toThrow(/not found/);
    });

    it("lists a project's own schedules and its repos' with their last run", async () => {
        const { schedules: list } = await client().listSchedules({ projectId: PROJECT });
        expect(list.map(s => [s.title, s.projectId, s.repoId, s.enabled, s.cronText, s.lastRun?.status])).toEqual([
            ['Digest', PROJECT, '', true, 'At 09:00', undefined],
            ['Deps', PROJECT, 'ws-app', false, '', ScheduleRunStatus.FAILED],
        ]);
        expect(list[0].nextRunAt?.seconds).toBe(BigInt(Date.parse('2026-12-14T09:00:00Z') / 1000));
        expect(list[1].lastRun).toMatchObject({ chatId: 'p9', error: 'Build failed' });
        const all = await client().listSchedules({});
        expect(all.schedules.map(s => [s.title, s.projectId, s.running])).toEqual([['Deps', '', false], ['Other', '', true], ['Digest', PROJECT, false]]);
    });

    it('turns a schedule on and off and runs it now', async () => {
        const id = encodeScheduleId('ws-app', 'deps');
        const on = await client().updateSchedule({ id, enabled: true });
        expect(on.schedule?.enabled).toBe(true);
        expect(rest.find(r => r.method === 'PATCH')?.body).toEqual({ status: 'active' });
        await client().updateSchedule({ id, enabled: false });
        expect(rest.filter(r => r.method === 'PATCH').at(-1)?.body).toEqual({ status: 'paused' });
        const run = await client().runSchedule({ id });
        expect(run.run).toMatchObject({ status: ScheduleRunStatus.RUNNING, chatId: 'p10' });
        expect(run.schedule?.running).toBe(true);
        await expect(client().runSchedule({ id: encodeScheduleId('ws-app', 'missing') })).rejects.toMatchObject({ code: Code.NotFound });
    });
});
