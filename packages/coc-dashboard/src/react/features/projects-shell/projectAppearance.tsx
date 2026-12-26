/**
 * projectAppearance — the icons and colors a project can pick, like the Claude app's project icon picker. The server
 * stores only the keys (`group.json` `icon` / `color`, listed as `projectIcon` / `projectColor`); what each key draws
 * lives here. Keys are stored, so never rename or remove one; add new ones only (the iOS app mirrors these lists).
 */

import { cn } from '../../ui';
import { tr } from '../../../i18n';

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
    cloud: <path d="M4.5 12.5a3 3 0 0 1-.3-6 4 4 0 0 1 7.6-.9 3.4 3.4 0 0 1 .2 6.9z" />,
    database: <><ellipse cx="8" cy="4" rx="5" ry="1.8" /><path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8" /></>,
    server: <><rect x="2" y="2.5" width="12" height="4.5" rx="1" /><rect x="2" y="9" width="12" height="4.5" rx="1" /><path d="M4.5 4.75h.01M4.5 11.25h.01" /></>,
    cpu: <><rect x="4" y="4" width="8" height="8" rx="1" /><rect x="6.25" y="6.25" width="3.5" height="3.5" /><path d="M6 1.5V4M10 1.5V4M6 12v2.5M10 12v2.5M1.5 6H4M1.5 10H4M12 6h2.5M12 10h2.5" /></>,
    lock: <><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5 7V5a3 3 0 0 1 6 0v2" /></>,
    shield: <path d="M8 1.5 13.5 3.5v4c0 3.3-2.3 5.9-5.5 7-3.2-1.1-5.5-3.7-5.5-7v-4z" />,
    key: <><circle cx="5" cy="11" r="2.75" /><path d="M7 9 13.5 2.5M11 5l1.75 1.75M9.5 6.5l1.25 1.25" /></>,
    gear: <><circle cx="8" cy="8" r="2" /><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" /></>,
    bug: <><rect x="4.5" y="5" width="7" height="9" rx="3.5" /><path d="M6 5a2 2 0 0 1 4 0M8 8v6M4.5 8.5H2M14 8.5h-2.5M4.6 11.5 2.5 13M11.4 11.5 13.5 13M4.8 6.5 3 5M11.2 6.5 13 5" /></>,
    puzzle: <path d="M3 4.5h3a2 2 0 1 1 4 0h3v3a2 2 0 1 1 0 4V14H3v-2.5a2 2 0 1 0 0-4z" />,
    cube: <path d="M8 1.5 14 4.5v7L8 14.5 2 11.5v-7zM2 4.5l6 3 6-3M8 7.5v7" />,
    chart: <path d="M2 2v12h12M5 11V8M8 11V5M11 11V7" />,
    calendar: <><rect x="2" y="3" width="12" height="11" rx="1.5" /><path d="M2 6.5h12M5 1.5v3M11 1.5v3" /></>,
    pencil: <path d="M11 2.5 13.5 5 5.5 13H3v-2.5zM9.5 4l2.5 2.5" />,
    palette: <><path d="M8 1.5a6.5 6.5 0 0 0 0 13c1 0 1.5-.7 1.5-1.4 0-1.1-1-1.4-1-2.3 0-.8.6-1.3 1.4-1.3h1.6a3 3 0 0 0 3-3c0-2.8-2.9-5-6.5-5z" /><circle cx="4.75" cy="7" r=".6" /><circle cx="7" cy="4.5" r=".6" /><circle cx="10.25" cy="5" r=".6" /></>,
    flag: <path d="M3 14.5V2M3 2.5h9l-2 3 2 3H3" />,
};

/** The icon a project shows before one is picked (the sidebar's group icon). */
const DEFAULT_ICON = <><rect x="1.5" y="3" width="13" height="10" rx="1.5" /><path d="M1.5 6h13" /></>;

export const PROJECT_COLORS: Record<string, { label: string; fg: string; bg: string }> = {
    gray: { label: tr('projects.gray'), fg: '#8a8a8a', bg: 'rgba(138,138,138,0.18)' },
    brown: { label: tr('projects.brown'), fg: '#a16b47', bg: 'rgba(161,107,71,0.18)' },
    red: { label: tr('projects.red'), fg: '#ef4444', bg: 'rgba(239,68,68,0.16)' },
    rose: { label: tr('projects.rose'), fg: '#f43f5e', bg: 'rgba(244,63,94,0.16)' },
    orange: { label: tr('projects.orange'), fg: '#f97316', bg: 'rgba(249,115,22,0.16)' },
    amber: { label: tr('projects.amber'), fg: '#d97706', bg: 'rgba(245,158,11,0.18)' },
    yellow: { label: tr('projects.yellow'), fg: '#ca8a04', bg: 'rgba(234,179,8,0.18)' },
    lime: { label: tr('projects.lime'), fg: '#65a30d', bg: 'rgba(132,204,22,0.18)' },
    green: { label: tr('projects.green'), fg: '#16a34a', bg: 'rgba(34,197,94,0.16)' },
    emerald: { label: tr('projects.emerald'), fg: '#059669', bg: 'rgba(16,185,129,0.16)' },
    teal: { label: tr('projects.teal'), fg: '#0d9488', bg: 'rgba(20,184,166,0.16)' },
    cyan: { label: tr('projects.cyan'), fg: '#0891b2', bg: 'rgba(6,182,212,0.16)' },
    sky: { label: tr('projects.sky'), fg: '#0284c7', bg: 'rgba(14,165,233,0.16)' },
    blue: { label: tr('projects.blue'), fg: '#3b82f6', bg: 'rgba(59,130,246,0.16)' },
    indigo: { label: tr('projects.indigo'), fg: '#6366f1', bg: 'rgba(99,102,241,0.16)' },
    purple: { label: tr('projects.purple'), fg: '#a855f7', bg: 'rgba(168,85,247,0.16)' },
    fuchsia: { label: tr('projects.fuchsia'), fg: '#d946ef', bg: 'rgba(217,70,239,0.16)' },
    pink: { label: tr('projects.pink'), fg: '#ec4899', bg: 'rgba(236,72,153,0.16)' },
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
            className={cn('flex flex-none items-center justify-center', box, !palette && 'text-ink-soft dark:text-ink-dark-soft', className)}
            style={palette ? { color: palette.fg, background: palette.bg } : undefined}>
            <svg width={px} height={px} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                {glyph}
            </svg>
        </span>
    );
}
