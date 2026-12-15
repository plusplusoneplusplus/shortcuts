/**
 * RowMenu — the "⋯" button and its pop-up menu used on Projects look rows
 * (projects in the sidebar, threads in the Threads tab). The menu opens below
 * the button (above it near the bottom of the window), arrow keys move between
 * items, Escape closes it, and while it is open each item's key runs it.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '../../ui';

export interface RowMenuItem {
    id: string;
    label: string;
    /** A single letter, or 'Backspace' (Delete also runs it). Shown on the right. */
    key?: string;
    danger?: boolean;
    separatorBefore?: boolean;
    /** Shown before the label. */
    icon?: React.ReactNode;
}

const MENU_WIDTH = 200;

export interface RowMenuButtonProps {
    items: RowMenuItem[];
    onSelect: (id: string) => void;
    /** Names the button ("More actions for X") and the menu ("X actions"). */
    name: string;
    /** `header`: an always-visible button; `row`: shown when the row (a `group`) is hovered. */
    placement?: 'row' | 'header';
    buttonTestId: string;
    menuTestId: string;
    /** Each item's test id is `${itemTestIdPrefix}${item.id}`. */
    itemTestIdPrefix: string;
    /** Tailwind group variant that reveals a `row` button, e.g. `group-hover/thread:opacity-100`. */
    revealClassName?: string;
    /** A custom trigger (such as a count chip) instead of the ⋯ button: its content, classes and accessible label. */
    trigger?: { content: React.ReactNode; className: string; label: string };
}

export function RowMenuButton({ items, onSelect, name, placement = 'row', buttonTestId, menuTestId, itemTestIdPrefix, revealClassName = 'group-hover:opacity-100', trigger }: RowMenuButtonProps) {
    const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const open = pos !== null;

    const close = () => setPos(null);
    // Focus returns to the button first: a dialog the item opens hands focus back there when it closes.
    const run = (id: string) => { close(); buttonRef.current?.focus(); onSelect(id); };

    const toggle = (event: React.MouseEvent) => {
        event.stopPropagation();
        if (open) { close(); return; }
        const rect = buttonRef.current?.getBoundingClientRect();
        if (!rect) return;
        setPos({ top: rect.bottom + 4, left: Math.max(8, Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8)) });
    };

    // Keep the menu on screen: flip it above the button when it would run off the bottom.
    useLayoutEffect(() => {
        if (!open || !menuRef.current || !buttonRef.current) return;
        const height = menuRef.current.offsetHeight;
        const rect = buttonRef.current.getBoundingClientRect();
        if (rect.bottom + 4 + height > window.innerHeight - 8) {
            setPos(p => (p ? { ...p, top: Math.max(8, rect.top - 4 - height) } : p));
        }
    }, [open]);

    useEffect(() => {
        if (!open) return;
        menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') { e.preventDefault(); close(); buttonRef.current?.focus(); return; }
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const item = items.find(i => i.key && (i.key.length === 1 ? i.key === e.key.toLowerCase() : i.key === e.key || (i.key === 'Backspace' && e.key === 'Delete')));
            if (item) { e.preventDefault(); run(item.id); return; }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const els = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
                const at = els.indexOf(document.activeElement as HTMLElement);
                const next = e.key === 'ArrowDown' ? (at + 1) % els.length : (at - 1 + els.length) % els.length;
                els[next]?.focus();
            }
        };
        const onDown = (e: MouseEvent) => {
            const target = e.target as Node;
            if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) close();
        };
        const onResize = () => close();
        document.addEventListener('keydown', onKey);
        document.addEventListener('mousedown', onDown);
        window.addEventListener('resize', onResize);
        return () => {
            document.removeEventListener('keydown', onKey);
            document.removeEventListener('mousedown', onDown);
            window.removeEventListener('resize', onResize);
        };
    }, [open]);

    return (
        <>
            <button ref={buttonRef} type="button" onClick={toggle} aria-label={trigger?.label ?? `More actions for ${name}`} aria-haspopup="menu" aria-expanded={open}
                title={trigger ? trigger.label : 'More'} data-testid={buttonTestId}
                className={trigger ? cn(trigger.className, open && 'bg-[#dcdcdc] dark:bg-[#3a3a3a]') : cn('flex items-center justify-center rounded text-[#616161] hover:bg-[#dcdcdc] dark:text-[#a0a0a0] dark:hover:bg-[#3a3a3a]',
                    placement === 'header' ? 'h-7 w-7 flex-none' : cn('absolute right-1 top-1/2 h-6 w-6 -translate-y-1/2 focus-visible:opacity-100', revealClassName),
                    open ? 'bg-[#dcdcdc] opacity-100 dark:bg-[#3a3a3a]' : placement === 'row' && 'opacity-0 [@media(pointer:coarse)]:opacity-100')}>
                {trigger ? trigger.content : <svg aria-hidden="true" width={placement === 'header' ? 16 : 14} height={placement === 'header' ? 16 : 14} viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>}
            </button>
            {open && (
                <div ref={menuRef} role="menu" aria-label={`${name} actions`} data-testid={menuTestId}
                    style={{ position: 'fixed', top: pos.top, left: pos.left, width: MENU_WIDTH }}
                    className="z-[1002] rounded-[10px] border border-[#d0d0d0] bg-white p-1 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]">
                    {items.map(item => (
                        <div key={item.id}>
                            {item.separatorBefore && <div className="mx-1.5 my-1 h-px bg-[#e0e0e0] dark:bg-[#3c3c3c]" />}
                            <button type="button" role="menuitem" onClick={event => { event.stopPropagation(); run(item.id); }} data-testid={`${itemTestIdPrefix}${item.id}`}
                                className={cn('flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none hover:bg-[#e8e8e8] focus:bg-[#e8e8e8] dark:hover:bg-[#37373d] dark:focus:bg-[#37373d]',
                                    item.danger ? 'text-[#dc2626] dark:text-[#f08080]' : 'text-[#1e1e1e] dark:text-[#cccccc]')}>
                                <span className="flex min-w-0 items-center gap-2">{item.icon && <span aria-hidden="true" className="flex-none text-[#616161] dark:text-[#a0a0a0]">{item.icon}</span>}<span className="truncate">{item.label}</span></span>
                                {item.key && <span aria-hidden="true" className="text-[11.5px] text-[#8a8a8a]">{item.key === 'Backspace' ? '⌫' : item.key.toUpperCase()}</span>}
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </>
    );
}
