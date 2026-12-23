import { useEffect, useRef, useState } from 'react';
import type { FileBlob } from './types';
import { tr } from '../../../i18n';

export function FileSaveConflict({ readDisk, onReload, onOverwrite, busy }: {
    readDisk: (signal: AbortSignal) => Promise<FileBlob>;
    onReload: () => void;
    onOverwrite: () => void;
    busy: boolean;
}) {
    const [disk, setDisk] = useState<FileBlob | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [reading, setReading] = useState(false);
    const request = useRef<AbortController | null>(null);
    useEffect(() => () => request.current?.abort(), []);

    const seeDisk = async () => {
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        setReading(true);
        setError(null);
        try {
            const blob = await readDisk(controller.signal);
            if (!controller.signal.aborted) setDisk(blob);
        } catch (err) {
            if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
        } finally {
            if (!controller.signal.aborted) setReading(false);
        }
    };

    return (
        <div role="alert" className="relative z-20 border-b border-amber-400 bg-amber-50 p-3 text-xs text-amber-950 dark:bg-[#3a3000] dark:text-amber-100" data-testid="file-save-conflict">
            <p>{tr('shared.fileChangedOnDisk')}</p>
            <div className="mt-2 flex gap-3">
                <button type="button" disabled={busy || reading} onClick={() => void seeDisk()}>{tr('shared.seeDiskVersion')}</button>
                <button type="button" disabled={busy} onClick={onReload}>{tr('shared.reloadDiskVersion')}</button>
                <button type="button" disabled={busy} onClick={onOverwrite}>{tr('shared.overwriteDiskVersion')}</button>
            </div>
            {error && <p>{error}</p>}
            {disk && <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap" data-testid="file-save-disk-version">
                {disk.encoding === 'utf-8' ? disk.content : tr('shared.diskVersionIsBinary')}
            </pre>}
        </div>
    );
}
