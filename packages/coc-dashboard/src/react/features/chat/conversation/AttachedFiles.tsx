import { useEffect, useState } from 'react';
import type { AttachedFileBlock } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { chatRpc } from '../../../api/chatRpc';
import { getCocClientFor } from '../../../api/cocClient';
import { formatFileSize, getAttachmentCategory, getAttachmentIcon } from '../../../types/attachments';
import { tr } from '../../../../i18n';

interface Props {
    files: AttachedFileBlock[];
    chatId?: string;
    turnIndex?: number;
    imageCount: number;
    sourceBaseUrl?: string;
}

function AttachedFile({ file, chatId, turnIndex, attachmentIndex, sourceBaseUrl }: {
    file: AttachedFileBlock;
    chatId?: string;
    turnIndex?: number;
    attachmentIndex: number;
    sourceBaseUrl?: string;
}) {
    const [data, setData] = useState<Uint8Array | null>(null);
    const [error, setError] = useState(false);
    const [loading, setLoading] = useState(false);
    const [url, setUrl] = useState<string>();
    const category = getAttachmentCategory(file.type, file.name);

    useEffect(() => {
        if (!data || category !== 'binary') return;
        const objectUrl = URL.createObjectURL(new Blob([Uint8Array.from(data).buffer], { type: file.type || 'application/octet-stream' }));
        setUrl(objectUrl);
        return () => URL.revokeObjectURL(objectUrl);
    }, [data, category, file.type]);

    async function load() {
        if (!file.path || data || loading) return;
        if (!chatId || turnIndex === undefined) {
            setError(true);
            return;
        }
        setLoading(true);
        setError(false);
        try {
            const result = await chatRpc(getCocClientFor(sourceBaseUrl)).getAttachment({
                chatId, messageId: `t${turnIndex}`, attachmentId: `a${attachmentIndex + 1}`,
            });
            if (!result.attachment || result.attachment.data.length === 0
                || (file.size >= 0 && result.attachment.data.length !== file.size)) throw new Error('Attachment unavailable');
            setData(result.attachment.data);
        } catch {
            setError(true);
        } finally {
            setLoading(false);
        }
    }

    return (
        <details className="max-w-full" onToggle={event => { if (event.currentTarget.open) void load(); }}>
            <summary className="flex max-w-[240px] cursor-pointer items-center gap-1.5 rounded border border-line-strong bg-[#f5f5f5] px-2 py-1 dark:border-line-dark dark:bg-raised-dark" data-testid="sent-file-chip">
                <span>{getAttachmentIcon(category)}</span>
                <span className="truncate text-xs">{file.name}</span>
                {file.size >= 0 && <span className="shrink-0 text-[10px] text-ink-faint">{formatFileSize(file.size)}</span>}
            </summary>
            {loading && <div role="status">{tr('common.loading')}</div>}
            {error && <div role="alert">{tr('chat.attachmentNoLongerAvailable')}</div>}
            {!file.path && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-xs">{file.content}</pre>}
            {file.path && data && category !== 'binary' && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-xs">{new TextDecoder().decode(data)}</pre>}
            {url && <a href={url} download={file.name}>{tr('common.download')}</a>}
        </details>
    );
}

export function AttachedFiles({ files, chatId, turnIndex, imageCount, sourceBaseUrl }: Props) {
    return <div className="flex flex-wrap gap-2" data-testid="sent-file-chips">
        {files.map((file, index) => <AttachedFile key={`${index}:${file.path}:${file.name}:${file.size}`} file={file} chatId={chatId} turnIndex={turnIndex}
            attachmentIndex={imageCount + index} sourceBaseUrl={sourceBaseUrl} />)}
    </div>;
}
