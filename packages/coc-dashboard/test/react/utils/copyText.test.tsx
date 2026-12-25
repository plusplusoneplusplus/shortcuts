import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { COPY_FAILED_EVENT, copyText } from '../../../src/react/utils/format';
import { CopyButton } from '../../../src/react/features/dev-tools/CopyButton';
import { buildTerminalContextMenuItems } from '../../../src/react/features/terminal/hooks/useTerminalClipboard';
import { computeStorageKey } from '../../../src/react/utils/diffCommentApi';
import { computeDiffCommentKey } from '../../../src/comments/diff-comment-utils';
import { tr } from '../../../src/i18n';

const originalExecCommand = document.execCommand;

function setClipboard(value: unknown) {
    Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
}

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setClipboard(undefined);
    document.execCommand = originalExecCommand;
});

describe('copyText', () => {
    it('uses navigator.clipboard when it exists', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        setClipboard({ writeText });
        document.execCommand = vi.fn(() => true);
        expect(await copyText('hello')).toBe(true);
        expect(writeText).toHaveBeenCalledWith('hello');
        expect(document.execCommand).not.toHaveBeenCalled();
    });

    it('copies through a hidden text field when navigator.clipboard is missing', async () => {
        setClipboard(undefined);
        let copied = '';
        document.execCommand = vi.fn(() => {
            copied = (document.activeElement as HTMLTextAreaElement).value;
            return true;
        });
        expect(await copyText('über 你好')).toBe(true);
        expect(document.execCommand).toHaveBeenCalledWith('copy');
        expect(copied).toBe('über 你好');
        expect(document.querySelector('textarea')).toBeNull();
    });

    it('falls back to the text field when navigator.clipboard rejects', async () => {
        setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) });
        document.execCommand = vi.fn(() => true);
        expect(await copyText('x')).toBe(true);
    });

    it('returns false and fires the failure event when nothing can copy', async () => {
        setClipboard(undefined);
        document.execCommand = vi.fn(() => false);
        const onFailed = vi.fn();
        window.addEventListener(COPY_FAILED_EVENT, onFailed);
        expect(await copyText('x')).toBe(false);
        expect(onFailed).toHaveBeenCalledTimes(1);
        expect(await copyText('x', { quiet: true })).toBe(false);
        expect(onFailed).toHaveBeenCalledTimes(1);
        window.removeEventListener(COPY_FAILED_EVENT, onFailed);
    });
});

describe('CopyButton when copying fails', () => {
    it('does not say Copied and reports the failure', async () => {
        setClipboard(undefined);
        document.execCommand = vi.fn(() => false);
        const onFailed = vi.fn();
        window.addEventListener(COPY_FAILED_EVENT, onFailed);
        render(<CopyButton text="abc" label="copy abc" testId="copy-abc" />);
        fireEvent.click(screen.getByTestId('copy-abc'));
        await waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
        expect(screen.getByTestId('copy-abc').textContent).toBe(tr('common.copy'));
        window.removeEventListener(COPY_FAILED_EVENT, onFailed);
    });

    it('says Copied after a successful fallback copy', async () => {
        setClipboard(undefined);
        document.execCommand = vi.fn(() => true);
        render(<CopyButton text="abc" label="copy abc" testId="copy-abc" />);
        fireEvent.click(screen.getByTestId('copy-abc'));
        await waitFor(() => expect(screen.getByTestId('copy-abc').textContent).toBe(tr('common.copied')));
    });
});

describe('plain-http only entries', () => {
    it('disables Paste with a reason when the page is not a secure context', () => {
        const actions = { copySelection: vi.fn(), paste: vi.fn(), copyAll: vi.fn(), selectAll: vi.fn(), clearTerminal: vi.fn() };
        vi.stubGlobal('isSecureContext', false);
        const paste = buildTerminalContextMenuItems(actions, { hasSelection: false }).find(i => i.label === tr('terminal.paste'));
        expect(paste?.disabled).toBe(true);
        expect(paste?.title).toBe(tr('ui.clipboardNeedsHttpsUseBrowserPaste'));
    });
});

describe('diff comment keys without crypto.subtle', () => {
    const ctx = { repositoryId: 'repo-é', oldRef: 'a1', newRef: 'b2', filePath: 'src/日本語/ファイル 🚀.ts' };
    const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

    it('keeps the ids of stored comments for non-ASCII paths', async () => {
        vi.stubGlobal('crypto', { subtle: undefined });
        expect(await computeStorageKey(ctx)).toBe(sha(ctx.repositoryId + ctx.oldRef + ctx.newRef + ctx.filePath));
        expect(await computeDiffCommentKey(ctx.repositoryId, ctx.oldRef, ctx.newRef, ctx.filePath))
            .toBe(sha(ctx.repositoryId + ctx.oldRef + ctx.newRef + ctx.filePath));
        expect(await computeStorageKey({ ...ctx, newRef: 'working-tree' } as any))
            .toBe(sha(ctx.repositoryId + ctx.filePath + 'working-tree'));
    });
});
