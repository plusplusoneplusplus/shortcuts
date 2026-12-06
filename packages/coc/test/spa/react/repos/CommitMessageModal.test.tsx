/**
 * Tests for CommitMessageModal — AI generation on open, edit, regenerate,
 * error fallback to manual typing, empty-message guard, and commit errors
 * that keep the dialog open with the message intact.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
    CommitMessageModal,
    describeCommitScope,
    type GeneratedCommitMessage,
} from '../../../../src/server/spa/client/react/features/git/working-tree/CommitMessageModal';

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function renderModal(opts: {
    generate?: () => Promise<GeneratedCommitMessage>;
    commit?: (message: string) => Promise<void>;
} = {}) {
    const generate = vi.fn(opts.generate ?? (() => Promise.resolve({ message: 'feat(git): add commit\n\nBody.', mode: 'all' as const, fileCount: 3 })));
    const commit = vi.fn(opts.commit ?? (() => Promise.resolve()));
    const onCancel = vi.fn();
    render(
        <CommitMessageModal
            initialScope={{ mode: 'all', fileCount: 2 }}
            generate={generate}
            commit={commit}
            onCancel={onCancel}
        />,
    );
    return { generate, commit, onCancel };
}

const textarea = () => screen.getByTestId('commit-message-textarea') as HTMLTextAreaElement;
const commitBtn = () => screen.getByTestId('commit-message-commit-btn') as HTMLButtonElement;

describe('describeCommitScope', () => {
    it('describes staged-only and stage-all modes with the file count', () => {
        expect(describeCommitScope({ mode: 'staged', fileCount: 1 })).toContain('1 file you staged');
        expect(describeCommitScope({ mode: 'all', fileCount: 4 })).toContain('all 4 files (including untracked)');
    });
});

describe('CommitMessageModal — generation', () => {
    it('shows loading, then fills the editable message and server scope', async () => {
        const gen = deferred<GeneratedCommitMessage>();
        const { generate } = renderModal({ generate: () => gen.promise });

        expect(generate).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('commit-message-generating')).toBeTruthy();
        expect(screen.getByTestId('commit-scope').textContent).toContain('all 2 files');
        expect(commitBtn().disabled).toBe(true);

        gen.resolve({ message: 'fix(x): repair y\n\nBecause.', mode: 'staged', fileCount: 5 });
        await waitFor(() => expect(textarea().value).toBe('fix(x): repair y\n\nBecause.'));
        expect(screen.queryByTestId('commit-message-generating')).toBeNull();
        expect(screen.getByTestId('commit-scope').textContent).toContain('5 files you staged');
        expect(commitBtn().disabled).toBe(false);
    });

    it('lets the user edit, then Regenerate replaces the message', async () => {
        const user = userEvent.setup();
        let n = 0;
        const { generate } = renderModal({
            generate: () => Promise.resolve({ message: `feat: try ${++n}`, mode: 'all', fileCount: 1 }),
        });
        await waitFor(() => expect(textarea().value).toBe('feat: try 1'));

        await user.type(textarea(), ' edited');
        expect(textarea().value).toBe('feat: try 1 edited');

        await user.click(screen.getByTestId('commit-message-regenerate-btn'));
        await waitFor(() => expect(textarea().value).toBe('feat: try 2'));
        expect(generate).toHaveBeenCalledTimes(2);
    });

    it('shows the AI error and still allows typing and committing a manual message', async () => {
        const user = userEvent.setup();
        const err = Object.assign(new Error('AI unavailable'), { body: { error: 'AI unavailable', mode: 'staged', fileCount: 7 } });
        const { commit } = renderModal({ generate: () => Promise.reject(err) });

        const errorEl = await screen.findByTestId('commit-message-generate-error');
        expect(errorEl.textContent).toContain('AI unavailable');
        expect(screen.getByTestId('commit-scope').textContent).toContain('7 files you staged');
        expect(textarea().readOnly).toBe(false);
        expect(commitBtn().disabled).toBe(true);

        await user.type(textarea(), 'chore: manual message');
        expect(commitBtn().disabled).toBe(false);
        await user.click(commitBtn());
        expect(commit).toHaveBeenCalledWith('chore: manual message');
    });
});

describe('CommitMessageModal — commit', () => {
    it('disables Commit when the message is empty or whitespace', async () => {
        const user = userEvent.setup();
        const { commit } = renderModal();
        await waitFor(() => expect(commitBtn().disabled).toBe(false));

        await user.clear(textarea());
        expect(commitBtn().disabled).toBe(true);
        await user.type(textarea(), '   ');
        expect(commitBtn().disabled).toBe(true);
        fireEvent.keyDown(textarea(), { key: 'Enter', ctrlKey: true });
        expect(commit).not.toHaveBeenCalled();
    });

    it('sends the edited message on Commit', async () => {
        const user = userEvent.setup();
        const { commit } = renderModal();
        await waitFor(() => expect(textarea().value).toContain('feat(git)'));
        await user.clear(textarea());
        await user.type(textarea(), 'feat: final');
        await user.click(commitBtn());
        expect(commit).toHaveBeenCalledWith('feat: final');
    });

    it('keeps the dialog open with the message when the commit fails', async () => {
        const user = userEvent.setup();
        const { commit, onCancel } = renderModal({
            commit: () => Promise.reject(new Error('pre-commit hook failed')),
        });
        await waitFor(() => expect(commitBtn().disabled).toBe(false));

        await user.click(commitBtn());
        const errorEl = await screen.findByTestId('commit-message-commit-error');
        expect(errorEl.textContent).toContain('pre-commit hook failed');
        expect(commit).toHaveBeenCalledTimes(1);
        expect(onCancel).not.toHaveBeenCalled();
        expect(screen.getByTestId('commit-message-modal')).toBeTruthy();
        expect(textarea().value).toBe('feat(git): add commit\n\nBody.');
        expect(commitBtn().disabled).toBe(false);
    });

    it('Cancel and Escape close the dialog', async () => {
        const user = userEvent.setup();
        const { onCancel } = renderModal();
        await user.click(screen.getByTestId('commit-message-cancel-btn'));
        expect(onCancel).toHaveBeenCalledTimes(1);
        fireEvent.keyDown(textarea(), { key: 'Escape' });
        expect(onCancel).toHaveBeenCalledTimes(2);
    });
});
