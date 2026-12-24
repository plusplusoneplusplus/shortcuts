/**
 * Tests for ConversationTurnBubble — user image gallery behavior.
 * User text remains plain/linkified (no MarkdownView).
 * Image galleries are restored for user turns.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false }),
}));

vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => <div data-testid="markdown-view" dangerouslySetInnerHTML={{ __html: html }} />,
}));

const mockQueueImages = vi.fn();
vi.mock('../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ queue: { images: mockQueueImages } }),
}));

function makeTurn(overrides: Partial<ClientConversationTurn> = {}): ClientConversationTurn {
    return {
        role: 'user',
        content: 'Hello world',
        timestamp: '2026-01-15T10:30:00Z',
        streaming: false,
        timeline: [],
        ...overrides,
    };
}

describe('ConversationTurnBubble — user image gallery', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        mockQueueImages.mockReset();
    });

    it('renders ImageGallery when a user turn has inline images', () => {
        render(<ConversationTurnBubble turn={makeTurn({ images: ['data:image/png;base64,aaaa', 'data:image/jpeg;base64,bbbb'] })} />);
        expect(screen.getByTestId('image-gallery')).toBeTruthy();
    });

    it('does not render ImageGallery when a user turn has no images', () => {
        render(<ConversationTurnBubble turn={makeTurn({ images: undefined })} />);
        expect(screen.queryByTestId('image-gallery')).toBeNull();
    });

    it('does not render ImageGallery for assistant turns even if images is present', () => {
        render(<ConversationTurnBubble turn={makeTurn({ role: 'assistant', content: 'Hi', images: ['data:image/png;base64,aaaa'] })} />);
        expect(screen.queryByTestId('image-gallery')).toBeNull();
    });

    it('renders the lazy "Load N images" button when imagesCount exists, no inline images, and taskId provided', () => {
        render(<ConversationTurnBubble turn={makeTurn({ imagesCount: 3, images: undefined })} taskId="task-1" />);
        const btn = screen.getByTestId('load-images-btn');
        expect(btn.textContent).toContain('Load 3 images');
    });

    it('does not render the lazy load button when taskId is missing', () => {
        render(<ConversationTurnBubble turn={makeTurn({ imagesCount: 3, images: undefined })} />);
        expect(screen.queryByTestId('load-images-btn')).toBeNull();
    });

    it('uses singular "image" when imagesCount is 1', () => {
        render(<ConversationTurnBubble turn={makeTurn({ imagesCount: 1, images: undefined })} taskId="task-1" />);
        const btn = screen.getByTestId('load-images-btn');
        expect(btn.textContent).toContain('Load 1 image');
        expect(btn.textContent).not.toContain('images');
    });

    it('renders user content as markdown without mounting MarkdownView', () => {
        render(<ConversationTurnBubble turn={makeTurn({ content: 'Hello **world**' })} />);
        const userText = screen.getByTestId('user-plain-text');
        expect(userText.querySelector('strong')?.textContent).toBe('world');
        expect(screen.queryByTestId('markdown-view')).toBeNull();
    });

    it('shows attached text as a file chip instead of message text', () => {
        const attachmentContext = '\n\n<attached_file name="a &quot;b&quot;&lt;.txt" type="text/plain" size="2">\nhi\n</attached_file>';
        const content = 'Please read' + attachmentContext;
        render(<ConversationTurnBubble turn={makeTurn({ content, attachmentContext, images: ['data:image/png;base64,aaaa'] })} />);
        expect(screen.getByTestId('user-plain-text').textContent).toBe('Please read');
        expect(screen.getByTestId('sent-file-chip').textContent).toContain('a "b"<.txt');
        expect(screen.getByTestId('sent-file-chip').textContent).toContain('2 B');
        expect(screen.getByTestId('image-gallery')).toBeTruthy();
        fireEvent.click(screen.getByTestId('sent-file-chip'));
        expect(screen.getByText('hi')).toBeTruthy();
    });

    it('keeps a bare attached_file tag in user text', () => {
        const content = 'I typed <attached_file> as text';
        render(<ConversationTurnBubble turn={makeTurn({ content })} />);
        expect(screen.getByTestId('user-plain-text').textContent).toBe(content);
        expect(screen.queryByTestId('sent-file-chip')).toBeNull();
    });

    it('keeps a typed file-shaped block when a real file follows it', () => {
        const typed = '<attached_file name="example.txt" type="text/plain" size="1">\nx\n</attached_file>';
        const attachmentContext = '\n\n<attached_file name="real.txt" type="text/plain" size="1">\ny\n</attached_file>';
        render(<ConversationTurnBubble turn={makeTurn({ content: typed + attachmentContext, attachmentContext })} />);
        expect(screen.getByTestId('user-plain-text').textContent).toContain('<attached_file name="example.txt"');
        expect(screen.getByTestId('user-plain-text').textContent).toContain('x</attached_file>');
        expect(screen.getAllByTestId('sent-file-chip')).toHaveLength(1);
        expect(screen.getByTestId('sent-file-chip').textContent).toContain('real.txt');
    });
});

describe('ConversationTurnBubble — user image lightbox (AC-03)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        mockQueueImages.mockReset();
    });

    it('opens the zoomable lightbox when a user gallery image is clicked', () => {
        render(<ConversationTurnBubble turn={makeTurn({ images: ['data:image/png;base64,aaaa'] })} />);
        fireEvent.click(screen.getAllByTestId('image-gallery-item')[0]);

        // The real user-message image path (pasted images → ImageGallery) opens
        // the shared ImageLightbox; its AC-01 zoom controls confirm the enhanced
        // (zoomable) lightbox rather than a plain overlay.
        expect(screen.getByTestId('image-lightbox')).toBeTruthy();
        expect(screen.getByTestId('lightbox-zoom-in')).toBeTruthy();
        expect(screen.getByTestId('lightbox-zoom-out')).toBeTruthy();
        expect(screen.getByTestId('lightbox-reset')).toBeTruthy();
    });

    it('opens the lightbox when an inline image in the user-content path is clicked', () => {
        render(<ConversationTurnBubble turn={makeTurn({ content: 'see image' })} />);
        const container = screen.getByTestId('user-plain-text');
        // Raw HTML in user content is escaped at generation, so inject the
        // exact markup the image() renderer emits to exercise the delegated handler
        // wired onto this dangerouslySetInnerHTML container.
        container.insertAdjacentHTML('beforeend', '<img class="chat-inline-image" src="https://example.com/a.png" alt="a">');
        fireEvent.click(container.querySelector('img.chat-inline-image')!);

        const lightbox = screen.getByTestId('image-lightbox');
        expect(lightbox.querySelector('img')?.getAttribute('src')).toBe('https://example.com/a.png');
    });

    it('ignores a broken inline image (chat-inline-image--error) in the user-content path', () => {
        render(<ConversationTurnBubble turn={makeTurn({ content: 'see image' })} />);
        const container = screen.getByTestId('user-plain-text');
        container.insertAdjacentHTML('beforeend', '<img class="chat-inline-image chat-inline-image--error" src="https://example.com/broken.png" alt="x">');
        fireEvent.click(container.querySelector('img.chat-inline-image')!);

        expect(screen.queryByTestId('image-lightbox')).toBeNull();
    });
});

describe('ConversationTurnBubble — lazy image fetch', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        mockQueueImages.mockReset();
    });

    it('fetches and displays images after clicking load button', async () => {
        mockQueueImages.mockResolvedValue({ images: ['data:image/png;base64,fetched1', 'data:image/png;base64,fetched2'] });
        render(<ConversationTurnBubble turn={makeTurn({ imagesCount: 2, images: undefined })} taskId="task-1" />);

        const btn = screen.getByTestId('load-images-btn');
        fireEvent.click(btn);

        await waitFor(() => {
            expect(screen.getByTestId('image-gallery')).toBeTruthy();
        });
        expect(mockQueueImages).toHaveBeenCalledWith('task-1');
    });

    it('shows loading skeleton while fetching', async () => {
        let resolve: (v: any) => void;
        mockQueueImages.mockReturnValue(new Promise(r => { resolve = r; }));
        render(<ConversationTurnBubble turn={makeTurn({ imagesCount: 2, images: undefined })} taskId="task-1" />);

        fireEvent.click(screen.getByTestId('load-images-btn'));

        await waitFor(() => {
            expect(screen.getByTestId('image-gallery-loading')).toBeTruthy();
        });

        resolve!({ images: ['data:image/png;base64,done'] });
        await waitFor(() => {
            expect(screen.getByTestId('image-gallery')).toBeTruthy();
        });
    });

    it('shows retry button on fetch error', async () => {
        mockQueueImages.mockRejectedValue(new Error('network'));
        render(<ConversationTurnBubble turn={makeTurn({ imagesCount: 2, images: undefined })} taskId="task-1" />);

        fireEvent.click(screen.getByTestId('load-images-btn'));

        await waitFor(() => {
            expect(screen.getByTestId('retry-images-btn')).toBeTruthy();
        });
    });
});
