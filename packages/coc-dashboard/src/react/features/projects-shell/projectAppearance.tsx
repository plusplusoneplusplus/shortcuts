/**
 * projectAppearance — the icons and colors a project can pick, like the
 * Claude app's project icon picker. The server stores only the keys
 * (`group.json` `icon` / `color`, listed as `projectIcon` / `projectColor`);
 * what each key draws lives here.
 */

import { cn } from '../../ui';

export const PROJECT_ICONS: Record<string, JSX.Element> = {
    folder: <path d="M2 4.5h4l1.5 1.5H14v7H2z" />,
    code: <path d="M6 4 2 8l4 4M10 4l4 4-4 4" />,
    terminal: <><rect x="1.5" y="3" width="13" height="10" rx="1.5" /><path d="M4.5 6.5 6.5 8l-2 1.5M8 10h3" /></>,
    book: <path d="M3 2.5h8a2 2 0 0 1 2 2v9H5a2 2 0 0 1-2-2zM3 11.5a2 2 0 0 1 2-2h8" />,
    rocket: <path d="M9 2c3 0 5 2 5 5l-5 5-5-5c0-3 2-5 5-5zM4 9l-2 5 5-2" />,
    star: <path d="M8 2l1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3 4.3 13.3l.8-4.1L2 6.3l4.2-.5z" />,
    leaf: <path d="M3 13c0-6 4-10 10-10 0 6-4 10-10 10zM3 13l5-5" />,
    flask: <path d="M6 2v4L2.5 13h11L10 6V2M5 2h6" />,
    bolt: <path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z" />,
    globe: <><circle cx="8" cy="8" r="6" /><path d="M2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12" /></>,
    chat: <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />,
    heart: <path d="M8 13.5S2 10 2 6a3 3 0 0 1 6-1 3 3 0 0 1 6 1c0 4-6 7.5-6 7.5z" />,
    music: <><path d="M6 12V3.5l7-1.5V10.5" /><circle cx="4.5" cy="12" r="1.5" /><circle cx="11.5" cy="10.5" r="1.5" /></>,
    camera: <><rect x="1.5" y="4.5" width="13" height="9" rx="1.5" /><circle cx="8" cy="9" r="2.5" /><path d="M5.5 4.5 6.5 2.5h3l1 2" /></>,
    briefcase: <><rect x="1.5" y="5" width="13" height="8.5" rx="1.5" /><path d="M5.5 5V3h5v2M1.5 9h13" /></>,
    home: <path d="M2 7.5 8 2.5l6 5V14H2z" />,
};

/** The icon a project shows before one is picked (the sidebar's group icon). */
const DEFAULT_ICON = <><rect x="1.5" y="3" width="13" height="10" rx="1.5" /><path d="M1.5 6h13" /></>;

export const PROJECT_COLORS: Record<string, { label: string; fg: string; bg: string }> = {
    gray: { label: 'Gray', fg: '#8a8a8a', bg: 'rgba(138,138,138,0.18)' },
    red: { label: 'Red', fg: '#ef4444', bg: 'rgba(239,68,68,0.16)' },
    orange: { label: 'Orange', fg: '#f97316', bg: 'rgba(249,115,22,0.16)' },
    yellow: { label: 'Yellow', fg: '#ca8a04', bg: 'rgba(234,179,8,0.18)' },
    green: { label: 'Green', fg: '#16a34a', bg: 'rgba(34,197,94,0.16)' },
    teal: { label: 'Teal', fg: '#0d9488', bg: 'rgba(20,184,166,0.16)' },
    blue: { label: 'Blue', fg: '#3b82f6', bg: 'rgba(59,130,246,0.16)' },
    purple: { label: 'Purple', fg: '#a855f7', bg: 'rgba(168,85,247,0.16)' },
    pink: { label: 'Pink', fg: '#ec4899', bg: 'rgba(236,72,153,0.16)' },
};

export const PROJECT_ICON_KEYS = Object.keys(PROJECT_ICONS);
export const PROJECT_COLOR_KEYS = Object.keys(PROJECT_COLORS);

/** A project's icon in its color; unknown or missing keys fall back to the plain group icon. */
export function ProjectIcon({ icon, color, size = 'sm', className }: { icon?: string; color?: string; size?: 'sm' | 'lg'; className?: string }) {
    const palette = color ? PROJECT_COLORS[color] : undefined;
    const glyph = (icon && PROJECT_ICONS[icon]) || DEFAULT_ICON;
    const box = size === 'lg' ? 'h-8 w-8 rounded-lg' : 'h-5 w-5 rounded-[5px]';
    const px = size === 'lg' ? 18 : 14;
    return (
        <span aria-hidden="true" data-testid="projects-project-icon" data-icon={icon ?? ''} data-color={color ?? ''}
            className={cn('flex flex-none items-center justify-center', box, !palette && 'text-[#616161] dark:text-[#a0a0a0]', className)}
            style={palette ? { color: palette.fg, background: palette.bg } : undefined}>
            <svg width={px} height={px} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                {glyph}
            </svg>
        </span>
    );
}
