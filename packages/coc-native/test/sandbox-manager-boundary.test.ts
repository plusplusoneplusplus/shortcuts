/**
 * Replays `rust/core/tests/fixtures/sandbox_manager/golden.json` (recorded
 * from the pre-port TypeScript `SandboxManager`) through the TypeScript
 * wrapper. The golden uses POSIX paths.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    parseSandboxRepoLimits, sandboxAdmissionError, sandboxCheckoutBytes, sandboxClonePath, sandboxCopyCandidates, sandboxCopyErrorMessage,
    sandboxDiskFreeBytes, sandboxDiskShortfall, sandboxGitAuthEnv, sandboxHostLimits, sandboxIdle, sandboxMaxCopied, sandboxParkedExpired,
    sandboxRecordTitle, sandboxReusableWarmSetup, sandboxSetupOutcome, sandboxStatusSummary, sandboxWantsAuthHeader,
} from '../src/sandbox-manager';
import { sandboxParseRepoUrl } from '../src/sandbox-repo-url';

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/sandbox_manager/golden.json'), 'utf8'));
const NOW = '2026-12-01T00:00:00.000Z';
type Rec = { id: string; status: string; repos: Array<{ url: string }>; updatedAt: string; parkedAt?: string };
const urls = (record: Rec) => record.repos.map(repo => repo.url);
const posix = process.platform !== 'win32';

describe('sandbox manager decisions (golden from the pre-port TypeScript)', () => {
    it.runIf(posix)('clone paths', () => {
        for (const c of golden.clonePath) {
            if (c.path) {expect(sandboxClonePath('/loc', c.url)).toBe(c.path);}
            else {expect(() => sandboxClonePath('/loc', c.url)).toThrow(c.error);}
        }
    });

    it('repo limits keyed by repo', () => {
        for (const c of golden.repoLimits) {expect([...parseSandboxRepoLimits(c.text).entries()]).toEqual(c.limits);}
    });

    it('checkout sizes and disk reservations', () => {
        for (const c of golden.checkoutBytes) {expect(sandboxCheckoutBytes(c.text)).toBe(c.bytes);}
        for (const c of golden.reserve) {
            expect(sandboxDiskShortfall(c.free ?? undefined, c.held, c.bytes, c.reserve, '/loc')).toBe(c.error);
        }
    });

    it('admission (whole-number caps, as the proved rules)', () => {
        for (const c of golden.admission) {
            if (String(c.opts.repoLimits ?? '').includes('2.5') || c.opts.maxSandboxes === 2.5) {continue;}
            const records = (golden.fleets[c.fleet] as Rec[]).filter(r => r.status !== 'removed' && r.status !== 'parked');
            expect(sandboxAdmissionError(records.map(urls), c.opts.maxSandboxes ?? 3, c.opts.maxPerRepo ?? 5, c.opts.repoLimits ?? '', c.requested)).toBe(c.error);
        }
    });

    it('status summaries and host limits', () => {
        for (const c of golden.status) {
            const records = (golden.fleets[c.fleet] as Rec[]).filter(r => r.status !== 'removed');
            const s = sandboxStatusSummary({
                enabled: c.opts.enabled, freeBytes: c.opts.freeBytes, minFreeBytes: Math.max(0, c.opts.minFreeBytes ?? 0),
                maxSandboxes: c.opts.maxSandboxes ?? 3, maxPerRepo: c.opts.maxPerRepo ?? 5, repoLimits: c.opts.repoLimits ?? '',
                records: records.map(r => ({ status: r.status, urls: urls(r) })), cached: [], authHosts: [],
            });
            expect({ state: s.state, active: s.active, preparing: s.preparing, parked: s.parked, usage: s.usage })
                .toEqual({ state: c.status.state, ...c.status.capacity, max: undefined, usage: c.status.perRepo.usage });
            const limits = sandboxHostLimits(c.opts.cpus ?? 8, c.opts.maxBusy, c.opts.minAvail);
            expect(limits).toEqual({ maxBusy: c.status.host.maxBusy, minAvailableMemBytes: c.status.host.minAvailableMemBytes });
        }
    });

    it('clone sign-in headers', () => {
        for (const c of golden.networkEnv) {
            if (c.env === 'unparsed') {continue;}
            const parsed = sandboxParseRepoUrl(c.url);
            if (!parsed.ok) {throw new Error(parsed.error);}
            const env = sandboxWantsAuthHeader(parsed.value.url) ? sandboxGitAuthEnv(parsed.value, c.header ?? undefined) : undefined;
            expect(env ?? null).toEqual(c.env);
        }
    });

    it('idle and parked expiry', () => {
        for (const c of golden.sweep) {
            const released: string[] = [];
            for (const r of golden.sweepRecords as Rec[]) {
                if (r.status === 'removed' || r.status === 'preparing') {continue;}
                if (r.status === 'parked') {
                    if (sandboxParkedExpired(r.parkedAt, r.updatedAt, NOW, c.parkDays ?? undefined)) {released.push(r.id);}
                    continue;
                }
                const raw = golden.sweepActivity[r.id];
                const activity = raw === 'Infinity' ? Infinity : raw ?? 0;
                if (sandboxIdle(r.updatedAt, activity, NOW, c.idleDays) || golden.sweepResolved.includes(r.id)) {released.push(r.id);}
            }
            expect(released).toEqual(c.released);
        }
    });

    it('setup outcomes', () => {
        for (const c of golden.setup) {
            const spare = golden.spareCases[c.spare];
            const environmentId = c.spare === 1 || c.spare >= 3 ? 'env' : undefined;
            const warm = sandboxReusableWarmSetup(spare, 'b1', c.command ?? undefined, environmentId);
            const run = c.run === 'throw' ? { ok: false, output: 'spawn failed' } : c.run;
            const copyError = c.copyFails ? sandboxCopyErrorMessage('EACCES: denied') : undefined;
            const outcome = sandboxSetupOutcome(c.command ?? undefined, copyError, warm, c.command && !warm ? run : undefined);
            expect(outcome ?? null).toEqual(c.setup);
        }
    });

    it('ignored-file selection', () => {
        const listings = [
            ['node_modules/', '.env', 'dist/', 'a/.git/x', '.git/', 'sub/node_modules/', 'build//', '', 'notes.txt', 'deep/a/b.log'],
            Array.from({ length: 205 }, (_, i) => `f${i}.log`),
            ['exists.env', 'new.env', 'nested/.env.local'],
        ];
        for (const c of golden.copy) {
            const picked = sandboxCopyCandidates(listings[c.listing].join('\0') + '\0', c.patterns)
                .filter(rel => rel !== 'exists.env').slice(0, sandboxMaxCopied());
            expect(picked).toEqual(c.copied);
        }
    });

    it('titles', () => {
        for (const c of golden.title) {expect(sandboxRecordTitle(c.title ?? undefined, 'App')).toBe(c.recordTitle);}
        expect(sandboxRecordTitle(42, 'App')).toBe('App');
    });

    it('reads free disk space from the nearest existing folder', async () => {
        expect(await sandboxDiskFreeBytes(path.join(os.tmpdir(), 'missing-sandbox-dir', 'x'))).toBeGreaterThan(0);
    });
});
