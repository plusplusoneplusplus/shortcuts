/**
 * The Share button of an artifact: a view-only link to a copy in the person's own cloud storage. Only a person shares,
 * never the AI. Nothing shows where the server can't share.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ShareAudience, StorageLinks, type ListStorageAccountsResponse, type Share, type StorageAccount } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../../api/coc-client';
import { getSpaCocClientErrorMessage } from '../../../api/cocClient';
import { sharesRpc, sharingUnavailable } from '../../../api/shares';
import { useDismiss } from '../../../hooks/ui/useDismiss';
import { browserCopyText } from '../hooks/useCanvasExport';
import { locale, tr } from '../../../../i18n';

const ACTION = 'px-2 py-1 text-[12px] rounded disabled:opacity-40 disabled:cursor-not-allowed ';
const PRIMARY = `${ACTION}bg-[#5b4bdb] text-white hover:bg-[#4a3bcc]`;
const PLAIN = `${ACTION}border border-[#e0e0e0] dark:border-[#3c3c3c] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]`;
const FIELD = 'w-full rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#1e1e1e] px-2 py-1 text-[12px]';

const audienceLabel = (audience: ShareAudience) =>
    audience === ShareAudience.ORGANIZATION ? tr('canvas.shareWithOrganization') : tr('canvas.shareWithAnyone');

export interface ShareMenuProps {
    client: CocClient;
    /** The artifact's `File.path`. */
    documentId: string;
    /** The saved revision; a new one can make the shared copy out of date. */
    revision: string;
    /** Inside the header's "…" menu: a menu row that opens the form below it, not a button with a popover. */
    inMenu?: boolean;
}

export function ShareMenu({ client, documentId, revision, inMenu }: ShareMenuProps) {
    const rpc = useMemo(() => sharesRpc(client), [client]);
    const [available, setAvailable] = useState(false);
    const [share, setShare] = useState<Share | null>(null);
    const [storage, setStorage] = useState<ListStorageAccountsResponse | null>(null);
    const accounts = storage?.accounts;
    const [open, setOpen] = useState(false);
    const [accountId, setAccountId] = useState('');
    const [audience, setAudience] = useState(ShareAudience.UNSPECIFIED);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [copied, setCopied] = useState(false);
    const button = useRef<HTMLButtonElement | null>(null);
    const menu = useRef<HTMLDivElement | null>(null);
    useDismiss(open, [menu, button], () => setOpen(false), { returnFocusTo: button });

    const fail = useCallback((err: unknown) => setError(getSpaCocClientErrorMessage(err, tr('canvas.shareFailed'))), []);

    useEffect(() => {
        let live = true;
        rpc.listShares({ documentId }).then(({ shares }) => {
            if (!live) return;
            setAvailable(true);
            setShare(shares[0] ?? null);
        }, err => {
            if (!live) return;
            setAvailable(!sharingUnavailable(err));
            fail(err);
        });
        return () => { live = false; };
    }, [rpc, documentId, revision, fail]);

    useEffect(() => {
        if (!open) return;
        let live = true;
        rpc.listStorageAccounts({}).then(answer => { if (live) setStorage(answer); }, err => { if (live) fail(err); });
        return () => { live = false; };
    }, [open, rpc, fail]);

    if (!available) return null;

    const run = async (action: () => Promise<Share | null | undefined>) => {
        setBusy(true);
        setError('');
        setCopied(false);
        try {
            setShare(await action() ?? null);
        } catch (err) {
            fail(err);
        } finally {
            setBusy(false);
        }
    };
    /** The login; with its provider where accounts are at several. */
    const nameOf = (known: StorageAccount) => {
        if (accounts?.every(other => other.providerId === known.providerId)) return known.login;
        return `${known.login} · ${storage?.providers.find(provider => provider.id === known.providerId)?.name ?? known.providerId}`;
    };
    const account = accounts?.find(known => known.id === accountId) ?? accounts?.[0];
    const chosen = account?.audiences.includes(audience) ? audience : account?.audiences[0];
    const sharedWith = accounts?.find(known => known.id === share?.accountId);

    const canRenew = !!share?.expiresAt || sharedWith?.links === StorageLinks.EXPIRING;
    const ended = !!share?.expiresAt && Number(share.expiresAt) <= Date.now();

    let body: ReactNode;
    if (share) {
        body = <>
            {share.url ? <>
                <div className="flex gap-1.5">
                    <input readOnly value={share.url} aria-label={tr('canvas.shareLink')} className={FIELD} onFocus={event => event.currentTarget.select()} data-testid="share-link" />
                    <button type="button" className={PRIMARY} data-testid="share-copy"
                        onClick={() => void browserCopyText(share.url).then(() => setCopied(true), fail)}>{copied ? tr('common.copied') : tr('common.copy')}</button>
                </div>
                <div className="text-[#848484]" data-testid="share-audience">
                    {audienceLabel(share.audience)}{sharedWith && ` · ${nameOf(sharedWith)}`}
                </div>
                {!!share.expiresAt && (
                    <div className={ended ? '' : 'text-[#848484]'} data-testid="share-end">
                        {tr(ended ? 'canvas.shareEnded' : 'canvas.shareWorksUntil', { date: new Date(Number(share.expiresAt)).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) })}
                    </div>
                )}
                {share.isOutOfDate && <div data-testid="share-out-of-date">{tr('canvas.shareOutOfDate')}</div>}
            </> : <div>{tr('canvas.shareHalfway')}</div>}
            <div className="flex gap-1.5">
                {share.url && share.isOutOfDate && (
                    <button type="button" className={PRIMARY} disabled={busy} data-testid="share-update"
                        onClick={() => void run(async () => (await rpc.updateShare({ documentId })).share)}>{tr('canvas.shareUpdate')}</button>
                )}
                {share.url && canRenew && (
                    <button type="button" className={ended ? PRIMARY : PLAIN} disabled={busy} data-testid="share-renew"
                        onClick={() => void run(async () => (await rpc.renewShare({ documentId })).share)}>{tr('canvas.shareRenew')}</button>
                )}
                <button type="button" className={PLAIN} disabled={busy} data-testid="share-stop"
                    onClick={() => void run(async () => { await rpc.deleteShare({ documentId }); return null; })}>{tr('canvas.shareStop')}</button>
            </div>
        </>;
    } else if (!accounts) {
        body = !error && <div className="text-[#848484]">{tr('common.loadingDots')}</div>;
    } else if (!account || !chosen) {
        body = <>
            <div>{tr('canvas.shareNeedsAccount')}</div>
            {/* The accounts are those of the server that has the artifact. */}
            <a className={`${PRIMARY} self-start no-underline`} data-testid="share-connect" onClick={() => setOpen(false)}
                href={`${client.options.baseUrl ?? ''}/#admin/settings/providers`.replace(/^\/#/, '#')}
                target={client.options.baseUrl ? '_blank' : undefined} rel="noreferrer">{tr('canvas.shareConnect')}</a>
        </>;
    } else {
        body = <>
            {accounts.length > 1 && (
                <select className={FIELD} aria-label={tr('canvas.shareAccount')} value={account.id} data-testid="share-account"
                    onChange={event => setAccountId(event.target.value)}>
                    {accounts.map(known => <option key={known.id} value={known.id}>{nameOf(known)}</option>)}
                </select>
            )}
            <select className={FIELD} aria-label={tr('canvas.shareWho')} value={chosen} data-testid="share-who"
                onChange={event => setAudience(Number(event.target.value))}>
                {account.audiences.map(who => <option key={who} value={who}>{audienceLabel(who)}</option>)}
            </select>
            {account.links === StorageLinks.EXPIRING && <div className="text-[#848484]" data-testid="share-will-end">{tr('canvas.shareWillEnd')}</div>}
            <button type="button" className={`${PRIMARY} self-start`} disabled={busy} data-testid="share-create"
                onClick={() => void run(async () => (await rpc.createShare({ documentId, accountId: account.id, audience: chosen })).share)}>
                {busy ? tr('canvas.sharing') : tr('canvas.shareCreate')}
            </button>
        </>;
    }

    const label = share?.url ? tr('canvas.shared') : tr('canvas.share');
    if (inMenu) {
        return (
            <div className="-mx-1.5 flex flex-col">
                <button ref={button} type="button" role="menuitem" aria-expanded={open} data-testid="canvas-panel-share"
                    className="flex w-full min-h-[30px] max-sm:min-h-[40px] items-center gap-2.5 rounded px-2 text-left text-[13px] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]"
                    onClick={() => setOpen(now => !now)}>
                    <span aria-hidden="true" className="h-4 w-4 flex-shrink-0" />
                    <span className="truncate">{label}</span>
                </button>
                {open && (
                    <div ref={menu} role="group" aria-label={tr('canvas.share')} data-testid="canvas-panel-share-menu"
                        className="flex flex-col gap-2 px-2 pb-1 pt-1 text-[12px] text-[#1e1e1e] dark:text-[#cccccc]">
                        {body}
                        {error && <div role="alert" className="text-red-500" data-testid="share-error">{error}</div>}
                    </div>
                )}
            </div>
        );
    }

    return (
        <div className="relative shrink-0">
            <button ref={button} type="button" aria-haspopup="dialog" aria-expanded={open} data-testid="canvas-panel-share"
                className="px-2 py-0.5 text-[11px] rounded text-[#616161] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d] transition-colors"
                onClick={() => setOpen(now => !now)}>
                {label}
            </button>
            {open && (
                <div ref={menu} role="dialog" aria-label={tr('canvas.share')} data-testid="canvas-panel-share-menu"
                    className="absolute right-0 top-6 z-20 flex w-[280px] flex-col gap-2 rounded-md border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#252526] text-[12px] text-[#1e1e1e] dark:text-[#cccccc] shadow-md p-3">
                    {body}
                    {error && <div role="alert" className="text-red-500" data-testid="share-error">{error}</div>}
                </div>
            )}
        </div>
    );
}
