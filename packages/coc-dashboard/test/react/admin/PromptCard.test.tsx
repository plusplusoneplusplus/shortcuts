/**
 * PromptCard — unit tests for the read-only prompt card component.
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PromptCard } from '../../../src/react/admin/PromptCard';

describe('PromptCard', () => {
    const defaultProps = {
        title: 'Read-only Mode',
        source: 'forge/copilot-sdk-wrapper/types.ts',
        description: 'System message injected in Ask-mode sessions blocking file edits',
        text: 'You are in read-only mode.',
    };

    it('renders the card with all fields', () => {
        render(<PromptCard {...defaultProps} />);

        expect(screen.getByText('Read-only Mode')).toBeDefined();
        expect(screen.getByText('forge/copilot-sdk-wrapper/types.ts')).toBeDefined();
        expect(screen.getByText('System message injected in Ask-mode sessions blocking file edits')).toBeDefined();
        expect(screen.getByTestId('prompt-text').textContent).toContain('You are in read-only mode.');
    });
});
