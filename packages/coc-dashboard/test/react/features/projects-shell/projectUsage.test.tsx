/**
 * Project settings > Usage: loads GetProjectUsage for the chosen period and
 * shows totals, models, threads (each opening its chat) and servers that
 * could not be counted.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { GetProjectUsageResponseSchema } from '@plusplusoneplusplus/coc-api';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const getProjectUsage = vi.fn();
vi.mock('../../../../src/react/api/rpc', async importOriginal => ({
    ...(await importOriginal<object>()),
    createRpcClient: () => ({ getProjectUsage: (...args: unknown[]) => getProjectUsage(...args) }),
}));

import { ProjectUsageSection, formatLines, formatShare, formatTokens, formatUsd, unpricedTokens, usageThreadHash, usageThreadNames } from '../../../../src/react/features/projects-shell/ProjectUsageSection';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };
const tokens = (total: number, usd?: number) => ({ totalTokens: BigInt(total), inputTokens: BigInt(total), turnCount: 1, ...(usd !== undefined ? { displayedUsdCost: usd } : {}) });

function response() {
    return create(GetProjectUsageResponseSchema, {
        total: tokens(3000, 1.5),
        models: [{ model: 'model-b', usage: tokens(2000, 1) }, { model: 'model-a', usage: tokens(1000, 0.5) }],
        threads: [
            { chatId: 't1', title: 'Fix login', linkId: 'L1', usage: tokens(2000, 1), pullRequests: 2, mergedPullRequests: 1, linesAdded: 1250, linesRemoved: 40, artifacts: 3, serverLabel: 'ubuntu-arm' },
            { chatId: 'orch', title: 'Platform', projectChat: true, usage: tokens(1000, 0.5) },
        ],
        threadCount: 1, pullRequests: 2, mergedPullRequests: 1, linesAdded: 1250, linesRemoved: 40, artifacts: 3, uncountedServers: ['mac-mini'], fileCount: 2, fileBytes: 2048n,
    });
}

describe('ProjectUsageSection', () => {
    beforeEach(() => {
        getProjectUsage.mockReset().mockResolvedValue(response());
    });

    it('shows totals, models, threads and uncounted servers for the last 30 days', async () => {
        render(<ProjectUsageSection project={project} onClose={vi.fn()} />);
        expect(await screen.findByTestId('project-usage-totals')).toHaveTextContent('3.0k');
        expect(getProjectUsage).toHaveBeenCalledWith({ projectId: 'group-p', days: 30 });
        expect(screen.getByTestId('project-usage-totals')).toHaveTextContent('$1.50');
        expect(screen.getByTestId('project-usage-models')).toHaveTextContent('model-b2.0k67%$1.00');
        const rows = screen.getAllByTestId('project-usage-thread');
        expect(rows[0]).toHaveTextContent('Fix login on ubuntu-arm2.0k67%2 (1 merged)+1.3k \u2212403$1.00');
        expect(screen.getByTestId('project-usage-totals')).toHaveTextContent('21 merged');
        expect(screen.getByTestId('project-usage-output')).toHaveTextContent('+1.3k \u221240 lines in PRs · 3 artifacts');
        expect(rows[1]).toHaveTextContent('Project chat');
        expect(screen.getByTestId('project-usage-thread-count')).toHaveTextContent('1+ project chat');
        expect(rows[0].querySelector('a')?.getAttribute('href')).toBe('#repos/group-p/project?thread=sandbox%3AL1');
        expect(rows[1].querySelector('a')?.getAttribute('href')).toBe('#repos/group-p/chats/orch');
        expect(screen.getByTestId('project-usage-uncounted')).toHaveTextContent('mac-mini not counted');
        expect(screen.getByTestId('project-usage-kinds')).toHaveTextContent('2 project files (2.0 KB)');
    });

    it('reloads for another period', async () => {
        render(<ProjectUsageSection project={project} onClose={vi.fn()} />);
        await screen.findByTestId('project-usage-totals');
        fireEvent.click(screen.getByTestId('project-usage-range-0'));
        await vi.waitFor(() => expect(getProjectUsage).toHaveBeenLastCalledWith({ projectId: 'group-p', days: 0 }));
    });

    it('formats tokens, cost and thread links', () => {
        expect([formatTokens(950), formatTokens(12_300), formatTokens(4_200_000)]).toEqual(['950', '12.3k', '4.2M']);
        expect([formatLines(0, 0), formatLines(1250, 40), formatLines(12_400, 3)]).toEqual(['+0 \u22120', '+1.3k \u221240', '+12k \u22123']);
        expect([formatUsd(undefined), formatUsd(0.004), formatUsd(2)]).toEqual(['', '<$0.01', '$2.00']);
        expect(usageThreadHash(project, { chatId: 'c2', projectChat: false, linkId: 'L1' }, 'c1')).toBe('#repos/group-p/project?thread=sandbox%3AL1%3Ac2');
        expect(usageThreadHash(project, { chatId: 'c3', projectChat: false, linkId: '' })).toBe('#repos/group-p/project?thread=c3');
    });

    it('formats billions, thousands separators and small shares', () => {
        expect(formatTokens(1_905_800_000)).toBe('1.9B');
        expect(formatTokens(999_960_000)).toBe('1.0B');
        expect(formatTokens(39_600_000)).toBe('39.6M');
        expect(formatTokens(999_960)).toBe('1.0M');
        expect(formatUsd(1103.29)).toBe('$1,103.29');
        expect(formatUsd(1_234_567.891)).toBe('$1,234,567.89');
        expect([formatShare(1, 1000), formatShare(0, 1000), formatShare(5, 1000), formatShare(1, 0)]).toEqual(['<1%', '0%', '1%', '']);
    });

    it('shows "no price" for unpriced rows and the tokens Est. cost leaves out', async () => {
        getProjectUsage.mockResolvedValue(create(GetProjectUsageResponseSchema, {
            total: tokens(2_000_000_000, 1103.29),
            models: [
                { model: 'claude-opus-5', usage: tokens(1_955_000_000, 1103.29) },
                { model: 'codex (default model)', usage: tokens(45_000_000) },
            ],
            threads: [
                { chatId: 'a', title: 'Priced', usage: tokens(1_955_000_000, 1103.29) },
                { chatId: 'b', title: 'Codex run', usage: tokens(40_000_000) },
                { chatId: 'c', title: 'Small codex run', usage: tokens(5_000_000) },
            ],
            threadCount: 3,
        }));
        render(<ProjectUsageSection project={project} onClose={vi.fn()} />);
        expect(await screen.findByTestId('project-usage-cost')).toHaveTextContent('$1,103.29');
        expect(screen.getByTestId('project-usage-cost-note')).toHaveTextContent('excludes 45.0M tokens without a known price');
        expect(screen.getByTestId('project-usage-totals')).toHaveTextContent('2.0B');
        const models = screen.getByTestId('project-usage-models');
        expect(models).toHaveTextContent('claude-opus-52.0B98%$1,103.29');
        expect(models).toHaveTextContent('codex (default model)45.0M2%no price');
        const rows = screen.getAllByTestId('project-usage-thread');
        expect(rows[1]).toHaveTextContent('Codex run40.0M2%no price');
        expect(rows[2]).toHaveTextContent('Small codex run5.0M<1%no price');
        expect(screen.getByTestId('project-usage-thread-count')).not.toHaveTextContent('project chat');
    });

    it('gives the names the width: empty PR, Lines and Artifacts columns are left out', async () => {
        getProjectUsage.mockResolvedValue(create(GetProjectUsageResponseSchema, {
            total: tokens(3000, 1.5),
            threads: [{ chatId: 't1', title: 'A long thread title that needs the free width', usage: tokens(3000, 1.5), serverLabel: 'ubuntu-arm' }],
            threadCount: 1,
        }));
        render(<ProjectUsageSection project={project} onClose={vi.fn()} />);
        const table = await screen.findByTestId('project-usage-threads');
        expect([...table.querySelectorAll('th')].map(th => th.textContent)).toEqual(['Thread', 'Tokens', 'Share', 'Cost']);
        const name = screen.getByTestId('project-usage-thread-name');
        expect(name).toHaveAttribute('title', 'A long thread title that needs the free width on ubuntu-arm');
        expect(name.className).toContain('truncate');
        expect(screen.getByTestId('project-usage-thread-server')).toHaveTextContent('on ubuntu-arm');
        expect(screen.getByTestId('project-usage-thread-server').className).toContain('whitespace-pre');
    });

    it('dates the project chat and rows that share a name', () => {
        const at = (iso: string) => ({ seconds: BigInt(Date.parse(iso) / 1000), nanos: 0 });
        const names = usageThreadNames([
            { chatId: 'p', title: 'Platform', projectChat: true, startedAt: at('2026-12-03T12:00:00Z') },
            { chatId: 'x', title: 'Fix login', projectChat: false, startedAt: at('2026-12-05T12:00:00Z') },
            { chatId: 'y', title: 'Fix login', projectChat: false, startedAt: at('2026-12-09T12:00:00Z') },
            { chatId: 'z', title: 'Unique', projectChat: false, startedAt: at('2026-12-10T12:00:00Z') },
        ] as never);
        expect(names.get('p')).toBe('Project chat \u00b7 Dec 3');
        expect(names.get('x')).toBe('Fix login \u00b7 Dec 5');
        expect(names.get('y')).toBe('Fix login \u00b7 Dec 9');
        expect(names.get('z')).toBe('Unique');
    });

    it('adds the time when rows share both name and date', () => {
        const at = (iso: string) => ({ seconds: BigInt(Date.parse(iso) / 1000), nanos: 0 });
        const names = usageThreadNames([
            { chatId: 'a', title: 'Reviewed to-dos', projectChat: false, startedAt: at('2026-11-29T09:05:00') },
            { chatId: 'b', title: 'Reviewed to-dos', projectChat: false, startedAt: at('2026-11-29T15:40:00') },
            { chatId: 'c', title: 'Reviewed to-dos', projectChat: false, startedAt: at('2026-11-30T10:00:00') },
        ] as never);
        expect(names.get('a')).toBe('Reviewed to-dos \u00b7 Nov 29, 9:05 AM');
        expect(names.get('b')).toBe('Reviewed to-dos \u00b7 Nov 29, 3:40 PM');
        expect(names.get('c')).toBe('Reviewed to-dos \u00b7 Nov 30');
    });

    it('counts unpriced tokens from rows without a cost', () => {
        expect(unpricedTokens([{ usage: tokens(10, 1) as never }, { usage: tokens(25) as never }, { usage: tokens(5) as never }])).toBe(30);
    });

    it('labels the list as chats and the tile as threads plus the project chat', async () => {
        getProjectUsage.mockResolvedValue(create(GetProjectUsageResponseSchema, {
            total: tokens(12_000, 1),
            threads: [
                { chatId: 'orch', title: 'Platform', projectChat: true, usage: tokens(1000, 0.1) },
                ...Array.from({ length: 11 }, (_, i) => ({ chatId: `t${i}`, title: `Thread ${i}`, usage: tokens(1000, 0.1) })),
            ],
            threadCount: 11,
        }));
        render(<ProjectUsageSection project={project} onClose={vi.fn()} />);
        expect(await screen.findByTestId('project-usage-thread-count')).toHaveTextContent('11+ project chat');
        expect(screen.getByTestId('project-usage-show-all')).toHaveTextContent('Show all 12 chats');
    });
});
