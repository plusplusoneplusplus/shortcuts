/**
 * The phone-width navigation menu button (☰) that opens the projects sidebar drawer. The shell's top bar shows it; a
 * page with its own header (the project chat) can host it instead, and the shell then drops its top bar so the page
 * has one header row, not two.
 */
import { createContext, useContext, useLayoutEffect } from 'react';
import { tr } from '../../../i18n';

export interface ProjectsNavMenu {
    /** Whether the drawer is open. */
    open: boolean;
    /** Inbox items that need the user, read out with the button. */
    inboxCount: number;
    /** Opens the drawer; the button is where Escape returns focus. */
    onOpen: (button: HTMLElement) => void;
    /** A page header shows the button: the shell hides its own top bar. Returns the release. */
    host: () => () => void;
}

/** Set by the shell on phone widths only; null on wide screens, where nothing changes. */
export const ProjectsNavMenuContext = createContext<ProjectsNavMenu | null>(null);

export function NavMenuButton({ menu }: { menu: ProjectsNavMenu }) {
    return (
        <button type="button" aria-label={tr('projects.openProjectsMenu')} aria-expanded={menu.open} data-testid="projects-menu-btn"
            onClick={event => menu.onOpen(event.currentTarget)}
            className="flex h-10 w-10 flex-none items-center justify-center rounded-md text-[18px] hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]">
            <span aria-hidden="true">☰</span>
            {menu.inboxCount > 0 && <span className="sr-only">{tr('projects.inboxCountInInbox', { inboxCount: menu.inboxCount })}</span>}
        </button>
    );
}

/** The menu button for a page header to show, or null on wide screens. Showing it hides the shell's top bar. */
export function useHostedNavMenu(): ProjectsNavMenu | null {
    const menu = useContext(ProjectsNavMenuContext);
    const host = menu?.host;
    useLayoutEffect(() => (host ? host() : undefined), [host]);
    return menu;
}
