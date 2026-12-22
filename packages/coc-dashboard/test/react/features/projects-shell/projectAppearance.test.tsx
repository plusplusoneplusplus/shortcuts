/**
 * Tests for the project icon and color lists. Keys are stored in group.json
 * (and mirrored by the iOS app), so the original keys must never go away.
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PROJECT_COLOR_KEYS, PROJECT_ICON_KEYS, ProjectIcon } from '../../../../src/react/features/projects-shell/projectAppearance';

const ORIGINAL_ICONS = ['folder', 'code', 'terminal', 'book', 'rocket', 'star', 'leaf', 'flask', 'bolt', 'globe', 'chat', 'heart', 'music', 'camera', 'briefcase', 'home'];
const ORIGINAL_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];

describe('project appearance lists', () => {
    it('keeps every original key so stored projects still render', () => {
        for (const key of ORIGINAL_ICONS) expect(PROJECT_ICON_KEYS).toContain(key);
        for (const key of ORIGINAL_COLORS) expect(PROJECT_COLOR_KEYS).toContain(key);
    });

    it('uses short lowercase keys the server accepts', () => {
        for (const key of [...PROJECT_ICON_KEYS, ...PROJECT_COLOR_KEYS]) expect(key).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
    });

    it('renders a new icon in a new color', () => {
        render(<ProjectIcon icon="database" color="indigo" />);
        const el = screen.getByTestId('projects-project-icon');
        expect(el.getAttribute('data-icon')).toBe('database');
        expect(el.style.color).toBe('rgb(99, 102, 241)');
        expect(el.querySelector('ellipse')).toBeTruthy();
    });
});
