import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Spinner } from '../../../src/react/ui/Spinner';

describe('Spinner', () => {
    it('renders with aria-label="Loading"', () => {
        render(<Spinner />);
        expect(screen.getByLabelText('Loading')).toBeTruthy();
    });
});
