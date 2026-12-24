import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachedFiles } from '../../src/react/features/chat/conversation/AttachedFiles';
import { restoreTurnFiles, restoreTurnImages } from '../../src/react/features/chat/utils/restoreTurnFiles';
import type { CocClient } from '../../src/react/api/coc-client';

const getAttachment = vi.hoisted(() => vi.fn());
vi.mock('../../src/react/api/chatRpc', () => ({ chatRpc: () => ({ getAttachment }) }));
vi.mock('../../src/react/api/cocClient', () => ({ getCocClientFor: () => ({}) }));

const text = { name: 'long.txt', path: '/tmp/long.txt', type: 'text/plain', size: 3, content: '' };
const binary = { name: 'a<b.bin', path: '/tmp/a.bin', type: 'application/octet-stream', size: 2, content: '' };

beforeEach(() => getAttachment.mockReset());

describe('sent file attachments', () => {
    it('loads the selected file from the message after its images', async () => {
        getAttachment.mockResolvedValue({ attachment: { data: new TextEncoder().encode('abc') } });
        render(<AttachedFiles files={[text, binary]} chatId="chat" turnIndex={3} imageCount={2} />);
        fireEvent.click(screen.getAllByTestId('sent-file-chip')[0]);
        await waitFor(() => expect(screen.getByText('abc')).toBeTruthy());
        expect(getAttachment).toHaveBeenCalledWith({ chatId: 'chat', messageId: 't3', attachmentId: 'a3' });
        expect(screen.getAllByTestId('sent-file-chip')[1].textContent).toContain('a<b.bin');
    });

    it('shows an error when the saved file is unavailable', async () => {
        getAttachment.mockResolvedValue({ attachment: { data: new Uint8Array() } });
        render(<AttachedFiles files={[text]} chatId="chat" turnIndex={3} imageCount={0} />);
        fireEvent.click(screen.getByTestId('sent-file-chip'));
        expect(await screen.findByRole('alert')).toBeTruthy();
    });

    it('restores all files before an edit and rejects missing bytes', async () => {
        getAttachment
            .mockResolvedValueOnce({ attachment: { data: new TextEncoder().encode('abc') } })
            .mockResolvedValueOnce({ attachment: { data: new Uint8Array([0, 255]) } });
        const files = await restoreTurnFiles({} as CocClient, 'chat', 3, 1, [text, binary]);
        expect(files.map(file => [file.name, file.dataUrl])).toEqual([
            ['long.txt', 'data:text/plain;base64,YWJj'],
            ['a<b.bin', 'data:application/octet-stream;base64,AP8='],
        ]);
        expect(getAttachment.mock.calls.map(([request]) => request.attachmentId)).toEqual(['a2', 'a3']);
        getAttachment.mockResolvedValueOnce({ attachment: { data: new Uint8Array() } });
        await expect(restoreTurnFiles({} as CocClient, 'chat', 3, 0, [text])).rejects.toThrow('Attachment unavailable');
    });

    it('restores lazy images before editing or retrying', async () => {
        getAttachment.mockResolvedValueOnce({ attachment: {
            name: 'image-1.png', mimeType: 'image/png', sizeBytes: 2n, data: new Uint8Array([0, 255]),
        } });
        const images = await restoreTurnImages({} as CocClient, 'chat', 3, 1);
        expect(images[0]).toMatchObject({ name: 'image-1.png', dataUrl: 'data:image/png;base64,AP8=' });
        expect(getAttachment).toHaveBeenCalledWith({ chatId: 'chat', messageId: 't3', attachmentId: 'a1' });
        getAttachment.mockResolvedValueOnce({ attachment: {
            name: 'image-1.png', mimeType: 'image/png', sizeBytes: 2n, data: new Uint8Array([0]),
        } });
        await expect(restoreTurnImages({} as CocClient, 'chat', 3, 1)).rejects.toThrow('Image unavailable');
    });
});
