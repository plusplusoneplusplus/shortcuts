import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachedFiles } from '../../src/react/features/chat/conversation/AttachedFiles';

const getAttachment = vi.hoisted(() => vi.fn());
vi.mock('../../src/react/api/chatRpc', () => ({ chatRpc: () => ({ getAttachment }) }));
vi.mock('../../src/react/api/cocClient', () => ({ getCocClientFor: () => ({}) }));

const text = { name: 'long.txt', path: '/tmp/long.txt', type: 'text/plain', size: 3, content: '' };
const binary = { name: 'a<b.bin', path: '/tmp/a.bin', type: 'application/octet-stream', size: 2, content: '' };

beforeEach(() => getAttachment.mockReset());

describe('sent file attachments', () => {
    it('opens inline text without requesting the file', async () => {
        render(<AttachedFiles files={[{ name: 'note.txt', path: '', type: 'text/plain', size: 3, content: 'abc' }]} imageCount={0} />);
        fireEvent.click(screen.getByTestId('sent-file-chip'));
        expect(screen.getByText('abc')).toBeTruthy();
        expect(getAttachment).not.toHaveBeenCalled();
    });

    it('loads a path-backed file after the images', async () => {
        getAttachment.mockResolvedValue({ attachment: { data: new TextEncoder().encode('abc') } });
        render(<AttachedFiles files={[text, binary]} chatId="chat" turnIndex={3} imageCount={2} />);
        fireEvent.click(screen.getAllByTestId('sent-file-chip')[0]);
        await waitFor(() => expect(screen.getByText('abc')).toBeTruthy());
        expect(getAttachment).toHaveBeenCalledWith({ chatId: 'chat', messageId: 't3', attachmentId: 'a3' });
        expect(screen.getAllByTestId('sent-file-chip')[1].textContent).toContain('a<b.bin');
    });

    it('explains when a path-backed file is gone', async () => {
        getAttachment.mockResolvedValue({ attachment: { data: new Uint8Array() } });
        render(<AttachedFiles files={[{ ...text, size: -1 }]} chatId="chat" turnIndex={3} imageCount={0} />);
        fireEvent.click(screen.getByTestId('sent-file-chip'));
        expect((await screen.findByRole('alert')).textContent).toBe('This file is no longer available');
    });

    it('offers a download for a path-backed binary file', async () => {
        const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture');
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        getAttachment.mockResolvedValue({ attachment: { data: new Uint8Array([0, 255]) } });
        const { unmount } = render(<AttachedFiles files={[binary]} chatId="chat" turnIndex={3} imageCount={1} />);
        fireEvent.click(screen.getByTestId('sent-file-chip'));
        const link = await screen.findByRole('link', { name: /download/i });
        expect(link.getAttribute('download')).toBe('a<b.bin');
        expect(link.getAttribute('href')).toBe('blob:fixture');
        expect(getAttachment).toHaveBeenCalledWith({ chatId: 'chat', messageId: 't3', attachmentId: 'a2' });
        unmount();
        expect(revoke).toHaveBeenCalledWith('blob:fixture');
        create.mockRestore();
        revoke.mockRestore();
    });
});
