/** Shell wiring checks complement the panel's rendered keep-alive/owner tests. */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
const react = path.join(__dirname, '../../../src/react');
const repo = fs.readFileSync(path.join(react, 'features/repo-detail/RepoDetail.tsx'), 'utf-8');
const group = fs.readFileSync(path.join(react, 'repos/RepoGroupView.tsx'), 'utf-8');

describe('workspace panel shell wiring', () => {
    it.each([['repo', repo], ['group', group]])('mounts one %s panel at every breakpoint without placement configuration', (_, source) => {
        expect(source.split('<UnifiedRightPanel').length - 1).toBe(1);
        expect(source).not.toContain('dockAvailable');
        expect(source).not.toContain('unifiedRightPanelEnabled');
        expect(source).toContain('<UnifiedPanelHostProvider host={unifiedPanelHost}>');
        expect(source).toContain('dock.isOpen && (isMobile || dockExpansion)');
    });
});
