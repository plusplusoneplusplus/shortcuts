/**
 * The new chat's project picker tells apart projects with the same name:
 * local ones first, then one group per server; the closed picker names the server.
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ProjectChip, type ProjectChoice } from '../../../../src/react/features/projects-shell/ProjectView';
import { buildProjectSections } from '../../../../src/react/features/projects-shell/projectsModel';

const local = buildProjectSections([{ id: 'group-a', name: 'CoC', virtual: true }])[0].projects[0];
const choices: ProjectChoice[] = [
    { selectionId: 'group-a', name: 'CoC' },
    { selectionId: 'group-b', name: 'AI-Repos' },
    { selectionId: 'remote:arm:group-c', name: 'CoC', remote: true, serverLabel: 'ubuntu-arm' },
    { selectionId: 'remote:arm:group-d', name: 'Notes', remote: true, serverLabel: 'ubuntu-arm' },
    { selectionId: 'remote:mac:group-e', name: 'Site', remote: true, serverLabel: 'mac' },
];

const select = () => screen.getByTestId('projects-chip') as HTMLSelectElement;
const text = (el: Element) => el.textContent;

describe('ProjectChip', () => {
    it('lists local projects first, then one group per server', () => {
        render(<ProjectChip scope={{ kind: 'project', project: local }} choices={choices} />);
        const groups = [...select().querySelectorAll('optgroup')];
        expect(groups.map(g => g.label)).toEqual(['ubuntu-arm', 'mac']);
        expect([...groups[0].querySelectorAll('option')].map(text)).toEqual(['CoC', 'Notes']);
        expect([...select().children].map(el => (el.tagName === 'OPTGROUP' ? (el as HTMLOptGroupElement).label : text(el)))).toEqual(['No project', 'CoC', 'AI-Repos', 'ubuntu-arm', 'mac']);
    });

    it('shows no groups with only local projects', () => {
        render(<ProjectChip scope={{ kind: 'global' }} choices={choices.slice(0, 2)} />);
        expect(select().querySelector('optgroup')).toBeNull();
    });

    it('names the server of a selected remote project in the closed picker', () => {
        const remote = { ...local, selectionId: 'remote:arm:group-c', baseUrl: 'http://arm', serverLabel: 'ubuntu-arm' };
        render(<ProjectChip scope={{ kind: 'project', project: remote }} choices={choices} />);
        expect(select().value).toBe('remote:arm:group-c');
        expect(select().selectedOptions[0].textContent).toBe('CoC · ubuntu-arm');
    });
});
