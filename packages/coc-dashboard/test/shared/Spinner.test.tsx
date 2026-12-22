import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Spinner } from '../../src/react/ui/Spinner';

describe('Spinner', () => {
    it('has aria-label="Loading"', () => {
        render(<Spinner />);
        expect(screen.getByLabelText('Loading')).toBeDefined();
    });
});
