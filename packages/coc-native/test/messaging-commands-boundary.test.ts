/**
 * N-API boundary tests for chat command replies and job notices.
 *
 * `rust/core/tests/messaging_commands.rs` pins the Rust to the TypeScript it
 * replaced; this replays the parts of its golden that the wrapper projects:
 * dates, missing fields, styling callbacks and the unions it returns.
 */

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    botController,
    describeGitFailure,
    findChatWorkspace,
    findNamedRemote,
    findNumberedRemote,
    formatAutoCompactionDetail,
    formatCompactReply,
    formatGitReply,
    formatGitSummary,
    formatJobNoticeLine,
    formatLocalTopics,
    formatQuotaReply,
    formatRemoteTopics,
    formatRemotes,
    formatRepoList,
    isNumberedRemote,
    pickLocalTopics,
    readBotControlClaim,
    readGitChanges,
    readTopicTarget,
} from '../src/messaging-commands';

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../rust/core/tests/fixtures/messaging_commands/golden.json'), 'utf8'));
const format = {
    strong: (text: string) => `**${text}**`, code: (text: string) => `\`${text}\``,
    escape: (text: string) => text.replace(/\*/g, '\\*'),
};
const optional = <T>(value: T | null): T | undefined => value ?? undefined;
const date = (ms: number | null) => ms === null ? undefined : new Date(ms);

function topic(row: any) {
    return {
        id: row.id, status: optional(row.status), title: row.title, customTitle: row.custom, promptPreview: row.preview,
        startTime: date(row.created), lastEventAt: date(row.activity), pinnedAt: row.pinned ? '2026-10-01' : undefined,
        workspaceId: row.workspace as string,
    };
}

describe('chat command replies through the addon', () => {
    it('ranks and lists local topics', () => {
        const names = new Map(golden.workspaces.map((ws: any) => [ws.id, ws.name ?? ws.id]));
        for (const row of golden.local) {
            const picked = pickLocalTopics(row.topics.map(topic), t => t.workspaceId, [...names.keys()] as string[], golden.now);
            expect(picked.map(t => t.id)).toEqual(row.picked);
            const rows = picked.map(t => ({
                topic: t, workspaceId: t.workspaceId, repo: names.get(t.workspaceId) as string, current: t.id === row.current,
            }));
            expect(formatLocalTopics(rows, format, { verbose: row.verbose, prefix: row.prefix, now: golden.now })).toBe(row.reply);
        }
    });

    it('lists remote servers and their topics', () => {
        const repo = { ref: '1.2', serverId: 's', server: 'dev*box', workspaceId: 'w', name: 're*po' };
        for (const row of golden.remote) {
            expect(formatRemoteTopics(repo, '1.2', row.topics.map(topic), format, { verbose: row.verbose, now: golden.now })).toBe(row.reply);
        }
        for (const { count, ...expected } of golden.remotes) {
            expect(formatRemotes(golden.servers.slice(0, count), golden.repos, format)).toEqual(expected);
        }
        const listed = golden.remotes.at(-1).refs;
        for (const row of golden.references) {
            const found = isNumberedRemote(row.arg)
                ? findNumberedRemote(row.arg, row.listed ? listed : undefined)
                : findNamedRemote(row.arg, golden.servers, golden.repos);
            if (typeof found === 'string') expect(found, row.arg).toBe(row.reply);
            else {
                expect(found, row.arg).toMatchObject(row.chosen);
                expect(formatRemoteTopics(found, row.arg, [], format, { now: golden.now })).toBe(row.reply);
            }
        }
    });

    it('reads what a select argument names', () => {
        for (const row of golden.select) {
            const found = findChatWorkspace(golden.names, row.arg);
            expect(found, row.arg).toBe(row.index === null ? undefined : golden.names[row.index]);
        }
        for (const row of golden.topicArgs) {
            expect(readTopicTarget(row.arg, golden.workspaces.map((ws: any) => ws.id)))
                .toEqual(row.refs.map(([workspaceId, processId]: string[]) => ({ workspaceId, processId })));
        }
        expect(readTopicTarget('3', [])).toBe(3);
        expect(formatRepoList([{ id: 'a', name: 'N*', rootPath: '/r/a' }, { id: 'b' }, { id: 'c', name: '', rootPath: '' }], format))
            .toBe(golden.repoLists[1].reply);
        expect(formatRepoList([], format)).toBe(golden.repoLists[0].reply);
    });

    it('formats quota, Git status and compaction replies', () => {
        for (const row of golden.quotas) {
            expect(formatQuotaReply({ providers: row.providers.map((provider: any) => ({
                id: provider.id, error: provider.failed ? 'private' : undefined,
                quotaTypes: provider.windows.map((w: any) => ({
                    type: w.type, isUnlimitedEntitlement: w.unlimited, remainingPercentage: w.remaining, resetDate: w.reset,
                })),
            })) }, golden.now)).toBe(row.reply);
        }
        expect(formatQuotaReply(null, golden.now)).toBe('Quota data is unavailable.');
        for (const { counts: [staged, unstaged, untracked, conflicts], ahead, reply } of golden.git) {
            const summary = formatGitSummary({ staged, unstaged, untracked, conflicts, ahead: optional(ahead) });
            expect(formatGitReply(1, [`r - ${summary}`])).toBe(reply);
        }
        for (const { message, reply } of golden.gitFailures) {
            expect(formatGitReply(1, [`r: ${describeGitFailure(message)}`])).toBe(reply);
        }
        expect(readGitChanges('# branch.ab +0 -0\nu UU a', 'UU a\n T b')).toEqual({ ordinary: ' M b', conflicts: 1, tracking: true });
        for (const { queued, before, after, reply } of golden.compact) {
            expect(formatCompactReply('T \\*x\\*', { queued: optional(queued), tokensBefore: before, tokensAfter: after })).toBe(reply);
        }
    });

    it('formats job notices', () => {
        for (const { status, title, operation, line } of golden.notices) {
            expect(formatJobNoticeLine('R', title, optional(operation), status)).toBe(line);
        }
        for (const { detail, outcome, ...run } of golden.auto) {
            expect(formatAutoCompactionDetail({ ...run, outcome: optional(outcome) })).toBe(detail);
        }
    });

    it('reads bot control claims', () => {
        for (const { value, result, error } of golden.control) {
            const claim = readBotControlClaim(value);
            if (error) expect(claim, JSON.stringify(value)).toBe(error);
            else {
                expect(claim).toEqual({ source: result.source, key: result.controllerKey, label: result.controllerLabel });
                expect(botController(result.source)).toEqual(claim);
            }
        }
        expect(readBotControlClaim({
            state: 'active', source: 'teams', controllerKey: 'teams-bridge', controllerLabel: 'Teams bridge', externalThreadUrl: undefined,
        })).toEqual(botController('teams'));
    });
});
