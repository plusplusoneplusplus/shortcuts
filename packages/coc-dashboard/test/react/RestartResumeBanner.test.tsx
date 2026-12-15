import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readPendingRestartResume, type RestartResumeState } from '@plusplusoneplusplus/coc-shared/coc';
import { RestartResumeBanner } from '../../src/react/features/chat/RestartResumeBanner';

const state: RestartResumeState = {
    interruptedAt: '2026-12-13T12:00:00Z', firesAt: '2026-12-13T12:00:10Z', attempt: 1, wakeupId: 'restart-resume_1',
};

describe('RestartResumeBanner', () => {
    it('says the turn was cut off and resumes automatically', () => {
        render(<RestartResumeBanner state={state} onResumeNow={vi.fn()} onCancel={vi.fn()} />);
        const banner = screen.getByTestId('restart-resume-banner');
        expect(banner.textContent).toContain('The server restarted during this turn.');
        expect(banner.textContent).not.toContain('Attempt');
    });

    it('shows the attempt after the first', () => {
        render(<RestartResumeBanner state={{ ...state, attempt: 2 }} onResumeNow={vi.fn()} onCancel={vi.fn()} />);
        expect(screen.getByTestId('restart-resume-banner').textContent).toContain('Attempt 2.');
    });

    it('wires Resume now and Cancel', async () => {
        const onResumeNow = vi.fn().mockResolvedValue({ ok: true });
        const onCancel = vi.fn().mockResolvedValue({ ok: true });
        render(<RestartResumeBanner state={state} onResumeNow={onResumeNow} onCancel={onCancel} />);
        fireEvent.click(screen.getByTestId('restart-resume-now'));
        await waitFor(() => expect(onResumeNow).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getByTestId('restart-resume-cancel')).not.toBeDisabled());
        fireEvent.click(screen.getByTestId('restart-resume-cancel'));
        await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    });

    it('is only shown for a resume that has not started', () => {
        expect(readPendingRestartResume({ restartResume: state })).toEqual(state);
        expect(readPendingRestartResume({ restartResume: { ...state, fired: true } })).toBeUndefined();
        expect(readPendingRestartResume({})).toBeUndefined();
    });

    it.each(['completed', 'cancelled', 'running', 'queued'])('hides persisted recovery when the current status is %s', status => {
        expect(readPendingRestartResume({ restartResume: state }, status)).toBeUndefined();
        expect(readPendingRestartResume({ restartResume: state }, 'failed')).toEqual(state);
    });
});
