import { useEffect, useState } from 'react';
import { getSpaCocClient } from '../api/cocClient';
import { ImageGallery, FilePathLink } from '../ui';
import { readQueueImages } from '../queue/queueRpc';
import { tr } from '../../i18n';

export function MetaRow({ label, value, breakAll }: { label: string; value: string; breakAll?: boolean }) {
    return (
        <>
            <span className="text-[#848484]">{label}</span>
            <span className={`text-[#1e1e1e] dark:text-[#cccccc] ${breakAll ? 'break-all' : ''}`}>{value}</span>
        </>
    );
}

export function FilePathValue({ label, value }: { label: string; value: string }) {
    return (
        <>
            <span className="text-[#848484]">{label}</span>
            <FilePathLink path={value} />
        </>
    );
}

export function PendingTaskPayload({ task }: { task: any }) {
    const payload = task.payload || {};
    const type = task.type || '';
    const [payloadImages, setPayloadImages] = useState<string[]>([]);
    const [payloadImagesLoading, setPayloadImagesLoading] = useState(false);

    useEffect(() => {
        setPayloadImages([]);
        setPayloadImagesLoading(false);
        if (!task?.id || !payload.hasImages || (payload.images && payload.images.length > 0)) return;
        setPayloadImagesLoading(true);
        readQueueImages(getSpaCocClient(), task.id)
            .then((data: any) => { setPayloadImages(data?.images || []); })
            .catch(() => { /* non-fatal */ })
            .finally(() => { setPayloadImagesLoading(false); });
    }, [task?.id, payload.hasImages]);

    const imagesSection = (() => {
        if (payloadImagesLoading) {
            return <ImageGallery images={[]} loading={true} imagesCount={payload.imagesCount} />;
        }
        const imgs = payload.images?.length > 0 ? payload.images : payloadImages;
        if (imgs.length > 0) {
            return <ImageGallery images={imgs} />;
        }
        return null;
    })();

    if (type === 'chat') {
        const ctx = payload.context || {};
        const mode = payload.mode || 'autopilot';
        const hasMeta = ctx.skills?.length || ctx.files?.length || ctx.taskGeneration || ctx.resolveComments || ctx.replication || mode !== 'autopilot';

        // Follow-up message
        if (payload.processId) {
            return (
                <div>
                    {payload.prompt && (
                        <>
                            <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc] mb-2">{tr('tasks.followUpMessage')}</h3>
                            <pre className="max-h-96 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]">
                                {payload.prompt}
                            </pre>
                        </>
                    )}
                    <div className="grid grid-cols-[140px_1fr] gap-x-4 gap-y-2 text-sm mt-3">
                        <MetaRow label={tr('tasks.parentProcess')} value={String(payload.processId)} />
                    </div>
                    {imagesSection}
                </div>
            );
        }

        if (ctx.taskGeneration) {
            const tg = ctx.taskGeneration;
            return (
                <div>
                    <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc] mb-2">{tr('tasks.taskGenerationDetails')}</h3>
                    <div className="grid grid-cols-[140px_1fr] gap-x-4 gap-y-2 text-sm mb-3">
                        {tg.name && <MetaRow label={tr('tasks.taskName')} value={tg.name} />}
                        {tg.targetFolder && <FilePathValue label={tr('tasks.targetFolder')} value={tg.targetFolder} />}
                        {tg.depth && <MetaRow label={tr('tasks.depth')} value={tg.depth} />}
                        {tg.mode && <MetaRow label={tr('tasks.mode')} value={tg.mode} />}
                        {payload.model && <MetaRow label={tr('common.model')} value={payload.model} />}
                    </div>
                    {payload.prompt && (
                        <>
                            <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc] mb-2">{tr('tasks.prompt')}</h3>
                            <pre className="max-h-96 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]">
                                {payload.prompt}
                            </pre>
                        </>
                    )}
                    {imagesSection}
                </div>
            );
        }

        if (ctx.resolveComments) {
            const rc = ctx.resolveComments;
            const commentIds = Array.isArray(rc.commentIds) ? rc.commentIds : [];
            return (
                <div>
                    <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc] mb-2">{tr('tasks.resolveCommentsDetails')}</h3>
                    <div className="grid grid-cols-[140px_1fr] gap-x-4 gap-y-2 text-sm mb-3">
                        {rc.filePath && <FilePathValue label={tr('tasks.document')} value={rc.filePath} />}
                        {!rc.filePath && rc.documentUri && <MetaRow label={tr('tasks.document')} value={rc.documentUri} breakAll />}
                        {commentIds.length > 0 && (
                            <MetaRow
                                label={tr('tasks.comments')}
                                value={`${commentIds.length} (${commentIds.join(', ')})`}
                                breakAll
                            />
                        )}
                    </div>
                    {payload.prompt && (
                        <>
                            <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc] mb-2">{tr('tasks.fullPrompt')}</h3>
                            <pre className="max-h-96 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c] mb-3">
                                {payload.prompt}
                            </pre>
                        </>
                    )}
                    {rc.documentContent && (
                        <details className="mt-2">
                            <summary className="cursor-pointer text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('tasks.documentSnapshot')}</summary>
                            <pre className="max-h-72 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c] mt-2">
                                {rc.documentContent}
                            </pre>
                        </details>
                    )}
                    {imagesSection}
                </div>
            );
        }

        // Standard chat (with optional context)
        return (
            <div>
                {hasMeta && (
                    <div className="grid grid-cols-[140px_1fr] gap-x-4 gap-y-2 text-sm mb-3">
                        {mode !== 'autopilot' && <MetaRow label={tr('tasks.mode')} value={mode} />}
                        {ctx.skills?.length > 0 && <MetaRow label={tr('tasks.skills')} value={ctx.skills.join(', ')} />}
                        {ctx.files?.map((f: string, i: number) => <FilePathValue key={i} label={i === 0 ? tr('tasks.file') : tr('tasks.context')} value={f} />)}
                    </div>
                )}
                {payload.prompt && (
                    <>
                        <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc] mb-2">{tr('tasks.prompt')}</h3>
                        <pre className="max-h-96 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]">
                            {payload.prompt}
                        </pre>
                    </>
                )}
                {ctx.blocks?.map((b: any, i: number) => (
                    <details key={i} className="mt-3">
                        <summary className="cursor-pointer text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{b.label || tr('tasks.context')}</summary>
                        <pre className="max-h-72 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c] mt-2">
                            {b.content}
                        </pre>
                    </details>
                ))}
                {imagesSection}
            </div>
        );
    }

    if (Object.keys(payload).length > 0) {
        return (
            <div>
                <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc] mb-2">{tr('tasks.payload')}</h3>
                <pre className="max-h-96 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]">
                    {JSON.stringify(payload, null, 2)}
                </pre>
                {imagesSection}
            </div>
        );
    }

    return imagesSection;
}
