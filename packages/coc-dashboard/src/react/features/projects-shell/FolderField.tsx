/** A folder on the server: typed, or found by browsing its folders. */

import { useState } from 'react';
import { Button } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { browseWorkspaceFolders } from '../../repos/repositoryService';
import { joinBrowserPath, type BrowserResponse } from '../../repos/useRepositoryFolderBrowser';
import { tr } from '../../../i18n';

const ENTRY = 'block w-full truncate rounded px-1.5 py-0.5 text-left hover:bg-[#e8e8e8] dark:hover:bg-[#333]';

export function FolderField({ path, onPath, label, placeholder, baseUrl, testId }: {
    path: string;
    onPath: (path: string) => void;
    label: string;
    placeholder?: string;
    baseUrl?: string;
    /** Prefix of the `-path`, `-browse` and `-browser` test ids. */
    testId: string;
}) {
    const [listing, setListing] = useState<BrowserResponse | null>(null);
    const [error, setError] = useState<string | null>(null);
    const browse = async (dir: string) => {
        setError(null);
        try {
            const found = await browseWorkspaceFolders(dir, baseUrl);
            setListing(found);
            onPath(found.path);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('repos.unableToBrowseThisPath')));
        }
    };
    return (
        <>
            <div className="flex gap-2">
                <input autoFocus value={path} onChange={e => onPath(e.target.value)} aria-label={label} placeholder={placeholder}
                    spellCheck={false} data-testid={`${testId}-path`}
                    className="min-w-0 flex-1 rounded-lg border border-[#d4d4d4] bg-[#fafafa] px-2.5 py-1.5 font-mono text-[12px] dark:border-[#3c3c3c] dark:bg-[#1e1e1e]" />
                <Button variant="secondary" className="flex-none" onClick={() => void browse(path.trim() || '~')} data-testid={`${testId}-browse`}>{tr('projects.browseFolders')}</Button>
            </div>
            {listing && (
                <div className="max-h-44 overflow-y-auto rounded-lg border border-[#e0e0e0] p-1.5 text-[12px] dark:border-[#3c3c3c]" data-testid={`${testId}-browser`}>
                    {(listing.drives ?? []).length > 1 && listing.drives!.map(drive => (
                        <button key={drive} type="button" className="mr-1 rounded border border-[#d0d0d0] px-1 dark:border-[#444]" onClick={() => void browse(drive)}>{drive}</button>
                    ))}
                    {listing.parent && <button type="button" className={ENTRY} onClick={() => void browse(listing.parent!)}>..</button>}
                    {(listing.entries ?? []).map(e => (
                        <button key={e.name} type="button" className={ENTRY} onClick={() => void browse(joinBrowserPath(listing.path, e.name))}>{e.name}</button>
                    ))}
                </div>
            )}
            {error && <div role="alert" className="break-words text-[12px] text-[#dc2626] dark:text-[#f87171]">{error}</div>}
        </>
    );
}
