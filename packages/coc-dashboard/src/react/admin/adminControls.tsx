/** Admin row primitives — shared presentational controls for settings surfaces. */

import { useId, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { highlightSettingsTerms, matchesSettingsTerms, nodeText, useAdminSettingsSearch } from './adminSettingsSearch';
import { tr } from '../../i18n';

/** Where a value comes from; shown only once it is no longer the plain built-in default. */
export function SourceBadge({ source, isDefault }: { source?: string; isDefault?: boolean }) {
    const s = source || 'default';
    if (s === 'default' && isDefault !== false) return null;
    const variant =
        s === 'cli' ? 'ar-src-cli' :
            s === 'env' ? 'ar-src-env' :
                s === 'file' || s === 'config' ? 'ar-src-config' :
                    '';
    const modifiedClass = isDefault === false ? ' ar-src-modified' : '';
    const label = isDefault === false ? tr('admin.modifiedLower') : s;
    const title = isDefault === false
        ? tr('admin.valueDiffersFromTheBuiltIn', { s })
        : tr('admin.sourceOf', { source: s });
    return <span className={`ar-src ${variant}${modifiedClass}`.trim()} title={title}>{label}</span>;
}

/** Closed-by-default block for a page's rarely needed settings; search shows its rows directly. */
export function AdminAdvanced({ children, 'data-testid': dataTestId }: { children: ReactNode; 'data-testid'?: string }) {
    const { terms } = useAdminSettingsSearch();
    if (terms.length > 0) return <>{children}</>;
    return (
        <details className="ar-advanced" data-testid={dataTestId}>
            <summary>{tr('admin.advanced')}</summary>
            {children}
        </details>
    );
}

const UNNAMED_FORM_CONTROLS = 'input:not([type="hidden"]), select, textarea';

/** Name form controls that have no label of their own after the row's name element, including ones added later. */
function useNameRowControls(nameId: string) {
    const controlRef = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const root = controlRef.current;
        if (!root) return;
        const nameControls = () => {
            root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(UNNAMED_FORM_CONTROLS)
                .forEach(el => {
                    if (el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') || Array.from(el.labels ?? []).some(l => l.textContent?.trim())) return;
                    el.setAttribute('aria-labelledby', nameId);
                });
        };
        nameControls();
        const observer = new MutationObserver(nameControls);
        observer.observe(root, { childList: true, subtree: true });
        return () => observer.disconnect();
    }, [nameId]);
    return controlRef;
}

export interface AdminRowProps {
    name: ReactNode;
    hint?: ReactNode;
    /** Extra search text (config key, group heading, synonyms). Never rendered. */
    keywords?: string;
    children: ReactNode;
    'data-testid'?: string;
}
export function AdminRow({ name, hint, keywords, children, 'data-testid': dataTestId }: AdminRowProps) {
    // In settings search mode a row hides itself unless it matches every term.
    const { terms, sectionText } = useAdminSettingsSearch();
    const nameId = useId();
    const controlRef = useNameRowControls(nameId);
    if (terms.length > 0
        && !matchesSettingsTerms([nodeText(name), nodeText(hint), keywords ?? '', sectionText].join(' '), terms)) {
        return null;
    }
    return (
        <div className="ar-row" data-testid={dataTestId}>
            <div className="ar-label-block">
                <div className="ar-name" id={nameId}>{highlightSettingsTerms(name, terms)}</div>
                {hint && <div className="ar-hint">{highlightSettingsTerms(hint, terms)}</div>}
            </div>
            <div className="ar-control" ref={controlRef}>{children}</div>
        </div>
    );
}

export interface AdminToggleProps {
    checked: boolean;
    onChange: (checked: boolean) => void;
    disabled?: boolean;
    'data-testid'?: string;
    'aria-label'?: string;
}
export function AdminToggle({ checked, onChange, disabled, 'data-testid': dataTestId, 'aria-label': ariaLabel }: AdminToggleProps) {
    return (
        <label className="ar-toggle">
            <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={e => onChange(e.target.checked)}
                data-testid={dataTestId}
                aria-label={ariaLabel}
            />
            <span className="ar-track" />
            <span className="ar-knob" />
        </label>
    );
}

interface AdminSegOption<T extends string | number> {
    value: T;
    label: string;
    testId?: string;
}
export interface AdminSegProps<T extends string | number> {
    value: T;
    onChange: (value: T) => void;
    options: ReadonlyArray<AdminSegOption<T>>;
    'aria-label'?: string;
}
export function AdminSeg<T extends string | number>({ value, onChange, options, 'aria-label': ariaLabel }: AdminSegProps<T>) {
    return (
        <div className="ar-seg" role="group" aria-label={ariaLabel}>
            {options.map(opt => (
                <button
                    key={String(opt.value)}
                    type="button"
                    className={value === opt.value ? 'is-on' : ''}
                    aria-pressed={value === opt.value}
                    onClick={() => onChange(opt.value)}
                    data-testid={opt.testId}
                >
                    {opt.label}
                </button>
            ))}
        </div>
    );
}

interface AdminInputSuffixProps {
    suffix: string;
    children: ReactNode;
}
export function AdminInputSuffix({ suffix, children }: AdminInputSuffixProps) {
    return (
        <span className="ar-input-suffix">
            {children}
            <span className="ar-suffix">{suffix}</span>
        </span>
    );
}
