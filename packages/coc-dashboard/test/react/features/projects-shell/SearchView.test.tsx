import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../../../../src/react/layout/quick-switcher/QuickSwitcher', () => ({
    QuickSwitcherDialog: ({ onClose }: { onClose: () => void }) => <button onClick={onClose}>Close shared palette</button>,
}));
import { SearchView } from '../../../../src/react/features/projects-shell/SearchView';
import { NEW_GLOBAL_CHAT_HASH } from '../../../../src/react/features/projects-shell/projectsModel';

describe('SearchView deep link', () => {
    it('uses the shared palette and returns to new chat on dismiss', () => {
        render(<SearchView />);
        fireEvent.click(screen.getByText('Close shared palette'));
        expect(window.location.hash).toBe(NEW_GLOBAL_CHAT_HASH);
    });
});
