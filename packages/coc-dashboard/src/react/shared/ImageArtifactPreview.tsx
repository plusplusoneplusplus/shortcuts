import { cloneElement, useCallback, useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { useCocClient, useUnresolvedRemoteServer } from '../repos/cloneRouting';
import { getWorkspaceIdFromSelectionId } from '../repos/cloneIdentity';
import { useWorkspaceOwner } from '../repos/workspaceOwnerContext';
import { getCanvas, recordErrorMessage } from '../features/canvas/canvasRecords';
import { imageArtifactSrc } from '../features/canvas/ImageArtifactView';
import { RemoteServerPending } from '../features/canvas/components/RemoteServerPending';
import { HOVER_CARD_CLASS, HOVER_CLOSE_MS, HOVER_OPEN_MS } from './link-chips/PrHoverCard';
import { tr } from '../../i18n';

function PreviewImage({ workspaceId, artifactId, title }: { workspaceId: string; artifactId: string; title: string }) {
    const client = useCocClient(workspaceId);
    const [image, setImage] = useState<{ client: typeof client; src: string } | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [decoded, setDecoded] = useState(false);
    useEffect(() => {
        let cancelled = false;
        setImage(null);
        setError(null);
        setDecoded(false);
        getCanvas(client, getWorkspaceIdFromSelectionId(workspaceId), artifactId).then(doc => {
            if (cancelled) return;
            const src = imageArtifactSrc(doc.content, doc.document?.mimeType);
            if (src) setImage({ client, src });
            else setError(tr('shared.unsupportedImageType'));
        }, err => {
            if (!cancelled) setError(recordErrorMessage(err, tr('shared.couldNotLoadPreview')));
        });
        return () => { cancelled = true; };
    }, [client, workspaceId, artifactId]);
    return (
        <>
            {!error && !decoded && <span role="status">{tr('shared.loadingPreview')}</span>}
            {error && <span role="alert">{error}</span>}
            {!error && image?.client === client && (
                <img src={image.src} alt={title} className="h-full w-full object-contain"
                    hidden={!decoded}
                    onLoad={() => setDecoded(true)}
                    onError={() => setError(tr('shared.couldNotLoadPreview'))} />
            )}
        </>
    );
}

function PreviewContent(props: { workspaceId: string; artifactId: string; title: string }) {
    const pendingServer = useUnresolvedRemoteServer(props.workspaceId);
    return pendingServer ? <RemoteServerPending serverId={pendingServer} /> : <PreviewImage {...props} />;
}

/** Lazy image tooltip shared by turn cards and the chat's artifact menu. */
export function ImageArtifactPreview({ workspaceId, artifactId, title, children }: {
    workspaceId: string;
    artifactId: string;
    title: string;
    children: ReactElement<{ 'aria-describedby'?: string }>;
}) {
    const owner = useWorkspaceOwner(workspaceId);
    const target = owner?.selectionId ?? workspaceId;
    const id = useId();
    const trigger = useRef<HTMLSpanElement>(null);
    const timer = useRef<ReturnType<typeof setTimeout>>();
    const touch = useRef(false);
    const [placement, setPlacement] = useState<{ top: number; left: number; width: number; height: number } | null>(null);
    const clearTimer = useCallback(() => clearTimeout(timer.current), []);
    const close = useCallback(() => { clearTimer(); setPlacement(null); }, [clearTimer]);
    const open = () => {
        clearTimer();
        const rect = trigger.current?.getBoundingClientRect();
        if (!rect) return;
        const width = Math.min(480, window.innerWidth - 16);
        const below = Math.max(0, window.innerHeight - rect.bottom - 14);
        const above = Math.max(0, rect.top - 14);
        const useAbove = below < 280 && above > below;
        const height = Math.min(360, useAbove ? above : below, window.innerHeight - 16);
        setPlacement({
            width, height,
            left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
            top: Math.max(8, Math.min(useAbove ? rect.top - height - 6 : rect.bottom + 6, window.innerHeight - height - 8)),
        });
    };
    const scheduleClose = () => { clearTimer(); timer.current = setTimeout(close, HOVER_CLOSE_MS); };
    useEffect(() => {
        const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
        window.addEventListener('keydown', escape);
        window.addEventListener('scroll', close, true);
        window.addEventListener('resize', close);
        return () => {
            clearTimer();
            window.removeEventListener('keydown', escape);
            window.removeEventListener('scroll', close, true);
            window.removeEventListener('resize', close);
        };
    }, [clearTimer, close]);
    return (
        <span ref={trigger} className="flex w-full min-w-0 max-w-sm"
            onPointerEnter={event => {
                if (event.pointerType === 'touch') return;
                touch.current = false;
                clearTimer();
                timer.current = setTimeout(open, HOVER_OPEN_MS);
            }}
            onPointerLeave={scheduleClose}
            onPointerDown={event => { touch.current = event.pointerType === 'touch'; if (touch.current) close(); }}
            onFocus={() => { if (!touch.current) open(); }}
            onBlur={() => { touch.current = false; scheduleClose(); }}
            onClick={close}>
            {cloneElement(children, { 'aria-describedby': placement ? id : undefined })}
            {placement && createPortal(
                <div id={id} role="tooltip" data-testid="image-artifact-preview"
                    className={`${HOVER_CARD_CLASS} flex items-center justify-center overflow-hidden`}
                    style={placement}
                    onPointerEnter={clearTimer} onPointerLeave={scheduleClose}
                    onClick={event => event.stopPropagation()}>
                    <PreviewContent key={`${target}:${artifactId}`} workspaceId={target} artifactId={artifactId} title={title} />
                </div>,
                document.body,
            )}
        </span>
    );
}
