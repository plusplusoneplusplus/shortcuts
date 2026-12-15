/**
 * Page-load process index seed: newest chats plus every active chat, not the
 * 5,000-row summaries read it replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const summaries = vi.fn();
vi.mock('../../../src/react/api/chatReads', () => ({ chatReads: () => ({ summaries }) }));

import { listProcessSummaries, PROCESS_INDEX_RECENT_LIMIT } from '../../../src/react/repos/repositoryService';

const page = (ids: string[]) => ({ summaries: ids.map(id => ({ id })), total: ids.length, limit: 0, offset: 0 });

beforeEach(() => summaries.mockReset());

describe('listProcessSummaries', () => {
    it('reads the newest page and the active chats, merged without duplicates', async () => {
        summaries.mockImplementation(async (query?: { status?: string[] }) =>
            query?.status ? page(['b', 'old-running']) : page(['a', 'b']));

        const result = await listProcessSummaries();

        expect(summaries).toHaveBeenCalledWith({ limit: PROCESS_INDEX_RECENT_LIMIT });
        expect(summaries).toHaveBeenCalledWith(expect.objectContaining({ status: ['running', 'queued', 'cancelling'] }));
        expect(PROCESS_INDEX_RECENT_LIMIT).toBeLessThan(5000);
        expect(result.summaries.map(s => s.id)).toEqual(['a', 'b', 'old-running']);
    });

    it('keeps the recent page when the active read fails', async () => {
        summaries.mockImplementation(async (query?: { status?: string[] }) => {
            if (query?.status) throw new Error('boom');
            return page(['a']);
        });
        expect((await listProcessSummaries()).summaries.map(s => s.id)).toEqual(['a']);
    });
});
