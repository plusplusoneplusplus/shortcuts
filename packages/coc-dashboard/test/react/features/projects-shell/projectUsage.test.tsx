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

import { ProjectUsageSection, formatLines, formatTokens, formatUsd, usageThreadHash } from '../../../../src/react/features/projects-shell/ProjectUsageSection';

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
});
