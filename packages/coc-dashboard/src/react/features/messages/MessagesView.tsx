/**
 * Messages: the signed-in user's Teams chats. Chat list on the left, the open chat on the right (newest at the
 * bottom, live), composer with Enter to send. Below the chats, the user's Teams teams and channels; a channel shows
 * its posts with their latest replies, refreshed every 30 seconds. Message text is shown as plain text; provider HTML
 * is never rendered.
 */

import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import {
    GroupAlerts, MessagingState, type ChannelPost, type ChatMessage, type Conversation, type MessageSearchHit, type Team,
} from '@plusplusoneplusplus/coc-api';
import { cn } from '../../ui';
import { messagesChatHash, MESSAGES_HASH } from '../projects-shell/projectsModel';
import {
    channelRouteId, conversationTime, conversationTitle, getMessagingStore, IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGES, messageTime,
    parseChannelRouteId, useMessaging, type ChannelRef, type MessagingSnapshot, type MessagingStore, type SendExtras,
} from './messagingStore';
import { startLiveRead } from '../../api/liveRead';
import { tr } from '../../../i18n';

const MUTED_TEXT = 'text-[#616161] dark:text-[#a0a0a0]';
const TYPING_THROTTLE_MS = 3000;
const SEARCH_DEBOUNCE_MS = 250;
/** How often an open, visible channel re-reads its newest posts. */
export const CHANNEL_REFRESH_MS = 30_000;

export function formatChatTime(ms: number, now = Date.now()): string {
    if (!ms) {return '';}
    const at = new Date(ms);
    const today = new Date(now);
    if (at.toDateString() === today.toDateString()) {return at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });}
    if (now - ms < 6 * 24 * 3600_000) {return at.toLocaleDateString([], { weekday: 'short' });}
    return at.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function initials(name: string): string {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    return (parts[0]?.[0] ?? '?').toUpperCase() + (parts[1]?.[0] ?? '').toUpperCase();
}

function Avatar({ name }: { name: string }) {
    return (
        <span aria-hidden className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#e8e8e8] text-[11px] font-semibold text-[#444] dark:bg-[#3c3c3c] dark:text-[#ddd]">
            {initials(name)}
        </span>
    );
}

function ConversationRow({ conversation, active }: { conversation: Conversation; active: boolean }) {
    const title = conversationTitle(conversation);
    const last = conversation.lastMessage;
    const preview = last ? `${last.fromMe ? 'You: ' : ''}${last.deleted ? tr('messages.thisMessageWasDeleted') : last.text || tr('messages.attachment')}` : '';
    return (
        <a href={messagesChatHash(conversation.id)} data-testid="messages-conversation"
            className={cn('flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-[#1e1e1e] no-underline hover:bg-[#f0f0f0] dark:text-[#cccccc] dark:hover:bg-[#2a2a2a]',
                active && 'bg-[#e8e8e8] dark:bg-[#323232]')}>
            <Avatar name={title} />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-1.5">
                    <span className={cn('min-w-0 flex-1 truncate', conversation.unread ? 'font-bold' : 'font-medium')}>{title}</span>
                    {conversation.muted && <span title={tr('messages.muted')} className={cn('text-[11px]', MUTED_TEXT)}>🔕</span>}
                    <span className={cn('shrink-0 text-[11px]', MUTED_TEXT)}>{formatChatTime(conversationTime(conversation))}</span>
                </span>
                <span className="flex items-center gap-1.5">
                    <span className={cn('min-w-0 flex-1 truncate text-[12px]', conversation.unread ? 'text-[#1e1e1e] dark:text-[#e0e0e0]' : MUTED_TEXT)}>{preview}</span>
                    {conversation.unread && <span data-testid="messages-unread-dot" aria-label={tr('messages.unread')} className="h-2 w-2 shrink-0 rounded-full bg-[#5b4bdb]" />}
                </span>
            </span>
        </a>
    );
}

/** One inline image of the open chat, read through the server. */
function InlineImage({ store, attachmentId, name }: { store: MessagingStore; attachmentId: string; name: string }) {
    const [url, setUrl] = useState('');
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        let live = true;
        store.image(attachmentId).then(u => { if (live) {setUrl(u);} }, () => { if (live) {setFailed(true);} });
        return () => { live = false; };
    }, [store, attachmentId]);
    if (failed) {return <span data-testid="messages-image-failed" className={cn('text-[12px]', MUTED_TEXT)}>{tr('messages.imageCouldNotBeLoaded')}</span>;}
    if (!url) {return <span data-testid="messages-image-loading" className="block h-24 w-32 animate-pulse rounded-lg bg-[#e8e8e8] dark:bg-[#333]" />;}
    return (
        <a href={url} target="_blank" rel="noreferrer" className="block">
            <img data-testid="messages-image" src={url} alt={name || tr('messages.image')} className="max-h-64 max-w-full rounded-lg" />
        </a>
    );
}

/** The quoted message above a reply: who wrote it and the start of its text. */
function QuoteBlock({ quoted, testId = 'messages-quote' }: { quoted: ChatMessage | undefined; testId?: string }) {
    return (
        <div data-testid={testId} className="mb-1 max-w-full border-l-2 border-[#5b4bdb] pl-2 text-[12px]">
            {quoted ? <>
                <div className="font-semibold">{quoted.fromMe ? tr('messages.you') : quoted.senderName || tr('messages.someone')}</div>
                <div className={cn('line-clamp-2', MUTED_TEXT)}>{quoted.deleted ? tr('messages.thisMessageWasDeleted') : quoted.text || tr('messages.attachment')}</div>
            </> : <div className={MUTED_TEXT}>{tr('messages.replyingToAnEarlierMessage')}</div>}
        </div>
    );
}

function MessageRow({ message, store, showSender, quoted, onReply }: {
    message: ChatMessage; store: MessagingStore; showSender: boolean; quoted?: ChatMessage; onReply?: (message: ChatMessage) => void;
}) {
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(message.text);
    const time = formatChatTime(messageTime(message));
    if (message.deleted) {
        return <div data-testid="messages-message" className={cn('px-4 py-1 text-[13px] italic', MUTED_TEXT)}>{tr('messages.thisMessageWasDeleted2')}</div>;
    }
    const save = async () => {
        if (draft.trim() && draft !== message.text) {await store.edit(message.id, draft);}
        setEditing(false);
    };
    return (
        <div data-testid="messages-message" className={cn('group relative flex px-4 py-0.5', message.fromMe ? 'justify-end' : 'justify-start')}>
            <div className={cn('flex max-w-[75%] flex-col', message.fromMe ? 'items-end' : 'items-start')}>
                {showSender && (
                    <div className={cn('mt-2 mb-0.5 text-[11px]', MUTED_TEXT)}>
                        {message.fromMe ? tr('messages.you') : message.senderName || tr('messages.someone')} · {time}{message.editedAt ? ` ${tr('messages.edited')}` : ''}
                    </div>
                )}
                {editing ? (
                    <div className="flex w-[min(480px,70vw)] flex-col gap-1">
                        <textarea data-testid="messages-edit-input" value={draft} onChange={e => setDraft(e.target.value)} rows={3}
                            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void save(); } if (e.key === 'Escape') {setEditing(false);} }}
                            className="w-full resize-none rounded-lg border border-[#c0c0c0] bg-transparent p-2 text-[13px] dark:border-[#4a4a4a]" />
                        <div className="flex justify-end gap-2 text-[12px]">
                            <button type="button" onClick={() => setEditing(false)} className="rounded px-2 py-1 hover:bg-[#eee] dark:hover:bg-[#333]">{tr('common.cancel')}</button>
                            <button type="button" onClick={() => void save()} className="rounded bg-[#5b4bdb] px-2 py-1 font-semibold text-white">{tr('common.save')}</button>
                        </div>
                    </div>
                ) : (
                    <div className={cn('whitespace-pre-wrap break-words rounded-2xl px-3 py-1.5 text-[13px]',
                        message.fromMe ? 'bg-[#e1effa] text-[#1e1e1e] dark:bg-[#1f3a52] dark:text-[#e8e8e8]' : 'bg-[#f3f3f3] text-[#1e1e1e] dark:bg-[#2b2b2b] dark:text-[#e0e0e0]')}>
                        {message.replyToId && <QuoteBlock quoted={quoted} />}
                        {message.text || (message.attachments.length === 0 && <span className={MUTED_TEXT}>{tr('messages.attachmentOrCardOpenInTeams')}</span>)}
                        {message.truncated && <span className={MUTED_TEXT}> …</span>}
                        {message.attachments.length > 0 && (
                            <div className="mt-1 flex flex-col gap-1">
                                {message.attachments.map((a, i) => a.kind === 'image' && a.id
                                    ? <InlineImage key={a.id} store={store} attachmentId={a.id} name={a.name} />
                                    : a.link
                                        ? <a key={i} data-testid="messages-file" href={a.link} target="_blank" rel="noreferrer" className="text-[12px] text-[#5b4bdb] underline">📎 {a.name || tr('messages.file')}</a>
                                        : <span key={i} data-testid="messages-file" className={cn('text-[12px]', MUTED_TEXT)}>📎 {a.name || tr('messages.file')}</span>)}
                            </div>
                        )}
                    </div>
                )}
            </div>
            {!editing && (
                <div className={cn('absolute -top-2 hidden gap-0.5 rounded-md border border-[#e0e0e0] bg-white p-0.5 text-[12px] shadow-sm group-hover:flex dark:border-[#3c3c3c] dark:bg-[#252526]',
                    message.fromMe ? 'right-4' : 'left-4')}>
                    <button type="button" title={tr('messages.like')} aria-label={tr('messages.like')} onClick={() => void store.react(message.id, 'like')} className="rounded px-1.5 py-0.5 hover:bg-[#f0f0f0] dark:hover:bg-[#333]">👍</button>
                    {onReply && <button type="button" data-testid="messages-reply" title={tr('messages.reply')} onClick={() => onReply(message)} className="rounded px-1.5 py-0.5 hover:bg-[#f0f0f0] dark:hover:bg-[#333]">{tr('messages.reply')}</button>}
                    <button type="button" title={tr('common.copy')} aria-label={tr('common.copy')} onClick={() => void navigator.clipboard?.writeText(message.text)} className="rounded px-1.5 py-0.5 hover:bg-[#f0f0f0] dark:hover:bg-[#333]">{tr('common.copy')}</button>
                    {message.fromMe && <>
                        <button type="button" data-testid="messages-edit" onClick={() => { setDraft(message.text); setEditing(true); }} className="rounded px-1.5 py-0.5 hover:bg-[#f0f0f0] dark:hover:bg-[#333]">{tr('common.edit')}</button>
                        <button type="button" data-testid="messages-delete" onClick={() => void store.remove(message.id)} className="rounded px-1.5 py-0.5 text-[#c42b1c] hover:bg-[#f0f0f0] dark:hover:bg-[#333]">{tr('common.delete')}</button>
                    </>}
                </div>
            )}
        </div>
    );
}

/** A person the composer's @ picker offers. */
export interface MentionCandidate {
    userId: string;
    displayName: string;
}

/** The `@query` the caret is in, if any: the text after the last `@` that starts a word. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
    const before = text.slice(0, caret);
    const at = before.lastIndexOf('@');
    if (at < 0 || (at > 0 && !/\s/.test(before[at - 1]))) {return null;}
    const query = before.slice(at + 1);
    if (query.length > 40 || /[\n@]/.test(query)) {return null;}
    return { start: at, query };
}

/** Image files a message can take; the rest are named in the error. */
export function acceptImages(files: File[], current: number): { images: File[]; error: string } {
    const images: File[] = [];
    let error = '';
    for (const file of files) {
        if (!IMAGE_TYPES.includes(file.type)) { error = tr('messages.nameIsNotAPngJpeg', { name: file.name || tr('messages.thatFile') }); continue; }
        if (file.size > MAX_IMAGE_BYTES) { error = tr('messages.nameIsLargerThan10Mb', { name: file.name || tr('messages.thatImage') }); continue; }
        if (current + images.length >= MAX_IMAGES) { error = tr('messages.atMostMaxImagesImagesPer', { MAX_IMAGES }); break; }
        images.push(file);
    }
    return { images, error };
}

function ImagePreview({ file, onRemove }: { file: File; onRemove: () => void }) {
    const url = useMemo(() => URL.createObjectURL(file), [file]);
    useEffect(() => () => URL.revokeObjectURL(url), [url]);
    return (
        <span className="relative inline-block" data-testid="messages-attachment">
            <img src={url} alt={file.name} className="h-14 w-14 rounded-md object-cover" />
            <button type="button" aria-label={tr('messages.removeName', { name: file.name })} onClick={onRemove}
                className="absolute -right-1.5 -top-1.5 rounded-full bg-[#444] px-1 text-[10px] leading-4 text-white">✕</button>
        </span>
    );
}

function Composer({ onSend, onTyping, disabled, placeholder = tr('messages.typeAMessage'), testId = 'messages-composer', sendTestId = 'messages-send', autoFocus = false,
    people, allowImages = false, replyTo, onCancelReply }: {
    onSend: (text: string, extras: SendExtras) => Promise<boolean>;
    onTyping?: () => void;
    disabled: boolean;
    placeholder?: string;
    testId?: string;
    sendTestId?: string;
    autoFocus?: boolean;
    /** People the @ picker offers; no picker without them. */
    people?: MentionCandidate[];
    /** Attach and paste images. */
    allowImages?: boolean;
    /** The message being replied to, quoted above the box. */
    replyTo?: ChatMessage;
    onCancelReply?: () => void;
}) {
    const [text, setText] = useState('');
    const [sending, setSending] = useState(false);
    const [images, setImages] = useState<File[]>([]);
    const [mentions, setMentions] = useState<MentionCandidate[]>([]);
    const [caret, setCaret] = useState(0);
    const [pick, setPick] = useState(0);
    const [attachError, setAttachError] = useState('');
    const lastTyping = useRef(0);
    const input = useRef<HTMLTextAreaElement>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const query = people?.length ? mentionQuery(text, caret) : null;
    const matches = query ? people!.filter(p => p.displayName.toLowerCase().includes(query.query.toLowerCase())).slice(0, 6) : [];
    const canSend = !!text.trim() || images.length > 0;
    const send = async () => {
        if (!canSend || sending) {return;}
        setSending(true);
        const ok = await onSend(text, { mentions, images, replyTo });
        setSending(false);
        if (ok) { setText(''); setImages([]); setMentions([]); setAttachError(''); }
    };
    const addImages = (files: File[]) => {
        const accepted = acceptImages(files, images.length);
        setAttachError(accepted.error);
        if (accepted.images.length) {setImages(current => [...current, ...accepted.images]);}
    };
    const choose = (person: MentionCandidate) => {
        if (!query) {return;}
        const inserted = `@${person.displayName} `;
        const next = text.slice(0, query.start) + inserted + text.slice(caret);
        const at = query.start + inserted.length;
        setText(next);
        setCaret(at);
        setMentions(current => current.some(m => m.userId === person.userId) ? current : [...current, person]);
        requestAnimationFrame(() => { input.current?.setSelectionRange(at, at); input.current?.focus(); });
    };
    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (matches.length > 0) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                setPick(p => (p + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
                return;
            }
            if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
                event.preventDefault();
                choose(matches[Math.min(pick, matches.length - 1)]);
                return;
            }
        }
        if (event.key === 'Escape' && replyTo && onCancelReply) {onCancelReply();}
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void send();
        }
    };
    const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
        if (!allowImages) {return;}
        const files = Array.from(event.clipboardData.files);
        if (files.length === 0) {return;}
        event.preventDefault();
        addImages(files);
    };
    return (
        <div className="relative flex flex-col gap-1.5">
            {replyTo && (
                <div className="flex items-start gap-2" data-testid="messages-replying">
                    <div className="min-w-0 flex-1"><QuoteBlock quoted={replyTo} testId="messages-reply-quote" /></div>
                    <button type="button" aria-label={tr('messages.cancelReply')} onClick={onCancelReply} className={cn('text-[12px]', MUTED_TEXT)}>✕</button>
                </div>
            )}
            {matches.length > 0 && (
                <div role="listbox" data-testid="messages-mention-picker" className="absolute bottom-full left-0 z-10 mb-1 w-[240px] rounded-lg border border-[#e0e0e0] bg-white p-1 text-[13px] shadow-lg dark:border-[#3c3c3c] dark:bg-[#252526]">
                    {matches.map((person, i) => (
                        <button key={person.userId} type="button" role="option" aria-selected={i === pick} data-testid="messages-mention-option"
                            onMouseDown={e => { e.preventDefault(); choose(person); }}
                            className={cn('flex w-full items-center gap-2 rounded px-2 py-1 text-left', i === pick && 'bg-[#f0f0f0] dark:bg-[#333]')}>
                            <Avatar name={person.displayName} /><span className="truncate">{person.displayName}</span>
                        </button>
                    ))}
                </div>
            )}
            {images.length > 0 && (
                <div className="flex flex-wrap gap-2">
                    {images.map((file, i) => <ImagePreview key={`${file.name}-${i}`} file={file} onRemove={() => setImages(current => current.filter((_, j) => j !== i))} />)}
                </div>
            )}
            {attachError && <div data-testid="messages-attach-error" className="text-[12px] text-[#c42b1c]">{attachError}</div>}
            <div className="flex items-end gap-2 rounded-xl border border-[#c8c8c8] px-3 py-2 focus-within:border-[#5b4bdb] dark:border-[#4a4a4a]">
                {allowImages && <>
                    <button type="button" data-testid="messages-attach" title={tr('messages.attachImages')} aria-label={tr('messages.attachImages')} disabled={disabled}
                        onClick={() => fileInput.current?.click()} className="rounded px-1 text-[15px] disabled:opacity-40">📎</button>
                    <input ref={fileInput} type="file" accept={IMAGE_TYPES.join(',')} multiple hidden data-testid="messages-attach-input"
                        onChange={e => { addImages(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
                </>}
                <textarea ref={input} data-testid={testId} value={text} disabled={disabled} rows={1} placeholder={placeholder} autoFocus={autoFocus}
                    onChange={event => {
                        setText(event.target.value);
                        setCaret(event.target.selectionStart ?? event.target.value.length);
                        setPick(0);
                        const now = Date.now();
                        if (onTyping && now - lastTyping.current > TYPING_THROTTLE_MS) { lastTyping.current = now; onTyping(); }
                    }}
                    onSelect={event => setCaret(event.currentTarget.selectionStart ?? 0)}
                    onKeyDown={onKeyDown}
                    onPaste={onPaste}
                    className="max-h-40 min-h-[22px] flex-1 resize-none bg-transparent text-[13px] outline-none" />
                <button type="button" data-testid={sendTestId} disabled={disabled || sending || !canSend} onClick={() => void send()}
                    className="rounded-lg bg-[#5b4bdb] px-3 py-1 text-[12px] font-semibold text-white disabled:opacity-40">{tr('messages.send')}</button>
            </div>
        </div>
    );
}

function NotificationSettings({ store, groups, doNotDisturb }: { store: MessagingStore; groups: GroupAlerts; doNotDisturb: boolean }) {
    const [open, setOpen] = useState(false);
    return (
        <div className="relative">
            <button type="button" data-testid="messages-notify-settings" aria-expanded={open} onClick={() => setOpen(o => !o)}
                title={tr('messages.notificationSettings')} className="rounded-md px-1.5 py-0.5 text-[13px] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2a2a]">
                {doNotDisturb ? '🔕' : '🔔'}
            </button>
            {open && (
                <div className="absolute right-0 z-10 mt-1 flex w-[230px] flex-col gap-2 rounded-lg border border-[#e0e0e0] bg-white p-3 text-[12px] shadow-lg dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <div className="font-semibold">{tr('messages.desktopNotifications')}</div>
                    <div className={MUTED_TEXT}>{tr('messages.directMessagesAlwaysNotify')}</div>
                    <label className="flex flex-col gap-1">
                        <span>{tr('messages.groupChatsAndMeetings')}</span>
                        <select data-testid="messages-group-alerts" value={groups}
                            onChange={e => void store.setNotifyPolicy(Number(e.target.value) as GroupAlerts, doNotDisturb)}
                            className="rounded border border-[#c8c8c8] bg-transparent px-1 py-0.5 dark:border-[#4a4a4a]">
                            <option value={GroupAlerts.MENTIONS_AND_REPLIES}>{tr('messages.mentionsAndReplies')}</option>
                            <option value={GroupAlerts.ALL}>{tr('messages.allMessages')}</option>
                            <option value={GroupAlerts.OFF}>{tr('common.off')}</option>
                        </select>
                    </label>
                    <label className="flex items-center gap-2">
                        <input type="checkbox" data-testid="messages-dnd" checked={doNotDisturb}
                            onChange={e => void store.setNotifyPolicy(groups, e.target.checked)} />
                        <span>{tr('messages.doNotDisturb')}</span>
                    </label>
                </div>
            )}
        </div>
    );
}

function NotReady({ state, error }: { state: MessagingState; error: string }) {
    return <div data-testid="messages-not-ready" className={cn('m-auto max-w-[420px] p-6 text-center text-[13px]', MUTED_TEXT)}><NotReadyText state={state} error={error} /></div>;
}

function NotReadyText({ state, error }: { state: MessagingState; error: string }) {
    const text = state === MessagingState.NOT_CONFIGURED
        ? error || tr('messages.teamsChatsAreNotSetUp')
        : state === MessagingState.SIGNED_OUT
            ? tr('messages.signInToTeamsWithThe')
            : error || tr('messages.connectingToTeams');
    return <>{text}</>;
}

/** A search snippet with its matches in bold; ranges count Unicode code points. */
export function Highlighted({ text, ranges }: { text: string; ranges: { start: number; length: number }[] }) {
    const chars = Array.from(text);
    const parts: { text: string; hit: boolean }[] = [];
    let at = 0;
    for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
        if (r.start < at || r.length <= 0 || r.start + r.length > chars.length) {continue;}
        if (r.start > at) {parts.push({ text: chars.slice(at, r.start).join(''), hit: false });}
        parts.push({ text: chars.slice(r.start, r.start + r.length).join(''), hit: true });
        at = r.start + r.length;
    }
    if (at < chars.length) {parts.push({ text: chars.slice(at).join(''), hit: false });}
    return <>{parts.map((p, i) => p.hit ? <mark key={i} className="bg-transparent font-bold text-inherit">{p.text}</mark> : <span key={i}>{p.text}</span>)}</>;
}

function SearchHitRow({ hit, conversation }: { hit: MessageSearchHit; conversation: Conversation | undefined }) {
    const sentAt = hit.sentAt ? Number(hit.sentAt.seconds) * 1000 : 0;
    return (
        <a href={messagesChatHash(hit.conversationId)} data-testid="messages-search-hit"
            className="flex flex-col gap-0.5 rounded-lg px-2.5 py-2 text-[13px] text-[#1e1e1e] no-underline hover:bg-[#f0f0f0] dark:text-[#cccccc] dark:hover:bg-[#2a2a2a]">
            <span className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate font-medium">{conversation ? conversationTitle(conversation) : tr('common.chat')}</span>
                <span className={cn('shrink-0 text-[11px]', MUTED_TEXT)}>{formatChatTime(sentAt)}</span>
            </span>
            <span className={cn('line-clamp-2 text-[12px]', MUTED_TEXT)}><Highlighted text={hit.snippet} ranges={hit.highlights} /></span>
        </a>
    );
}

function SearchBox({ store }: { store: MessagingStore }) {
    const [text, setText] = useState('');
    useEffect(() => {
        const timer = setTimeout(() => void store.search(text), text.trim() ? SEARCH_DEBOUNCE_MS : 0);
        return () => clearTimeout(timer);
    }, [text, store]);
    return (
        <div className="px-3 pb-2">
            <input type="search" data-testid="messages-search" value={text} placeholder={tr('messages.searchMessages')} aria-label={tr('messages.searchMessages')}
                onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') {setText('');} }}
                className="w-full rounded-md border border-[#d0d0d0] bg-transparent px-2.5 py-1 text-[13px] outline-none focus:border-[#5b4bdb] dark:border-[#4a4a4a]" />
        </div>
    );
}

function TeamsSection({ teams, openId, loaded, state, error }: {
    teams: Team[]; openId: string | null; loaded: boolean; state: MessagingState; error: string;
}) {
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
    const [hidden, setHidden] = useState(false);
    let note = '';
    if (state === MessagingState.NOT_CONFIGURED) {note = tr('messages.addTheTeamsTenantIdIn');}
    else if (state === MessagingState.SIGNED_OUT) {note = tr('messages.signInToTeamsInSettings');}
    else if (!loaded) {note = tr('messages.loadingTeams');}
    else if (error) {note = error;}
    else if (teams.length === 0) {note = tr('messages.youAreNotInAnyTeams');}
    return (
        <div data-testid="messages-teams" className="mt-2 border-t border-[#e8e8e8] pt-2 dark:border-[#333]">
            <button type="button" onClick={() => setHidden(h => !h)} aria-expanded={!hidden}
                className={cn('flex w-full items-center gap-1 px-2 py-1 text-left text-[11px] font-semibold uppercase tracking-wide', MUTED_TEXT)}>
                <span aria-hidden>{hidden ? '▸' : '▾'}</span>{' Teams'}
            </button>
            {!hidden && (note ? <div className={cn('px-2 py-2 text-[12px]', MUTED_TEXT)}>{note}</div> : teams.map(team => (
                <div key={team.id} data-testid="messages-team">
                    <button type="button" onClick={() => setCollapsed(c => ({ ...c, [team.id]: !c[team.id] }))} aria-expanded={!collapsed[team.id]}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] font-medium text-[#1e1e1e] hover:bg-[#f0f0f0] dark:text-[#cccccc] dark:hover:bg-[#2a2a2a]">
                        <span aria-hidden className={cn('w-3 text-[10px]', MUTED_TEXT)}>{collapsed[team.id] ? '▸' : '▾'}</span>
                        <span className="min-w-0 flex-1 truncate" title={team.description || undefined}>{team.name}</span>
                    </button>
                    {!collapsed[team.id] && team.channels.map(channel => {
                        const id = channelRouteId(team.id, channel.id);
                        return (
                            <a key={channel.id} href={messagesChatHash(id)} data-testid="messages-channel"
                                className={cn('flex items-center gap-1.5 rounded-lg py-1 pr-2.5 pl-8 text-[13px] text-[#1e1e1e] no-underline hover:bg-[#f0f0f0] dark:text-[#cccccc] dark:hover:bg-[#2a2a2a]',
                                    id === openId && 'bg-[#e8e8e8] dark:bg-[#323232]', channel.archived && 'opacity-60')}>
                                <span aria-hidden className={MUTED_TEXT}>#</span>
                                <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                                {channel.restricted && <span title={tr('messages.privateOrSharedChannel')} className={cn('text-[11px]', MUTED_TEXT)}>🔒</span>}
                                {channel.archived && <span className={cn('text-[11px]', MUTED_TEXT)}>{tr('messages.archived')}</span>}
                            </a>
                        );
                    })}
                </div>
            )))}
        </div>
    );
}

function PostMessage({ message, compact = false }: { message: ChatMessage; compact?: boolean }) {
    const name = message.fromMe ? tr('messages.you') : message.senderName || tr('messages.someone');
    return (
        <div data-testid={compact ? 'messages-reply' : 'messages-post-body'} className={cn('flex gap-2.5', compact ? 'py-1' : '')}>
            <Avatar name={message.senderName || name} />
            <div className="min-w-0 flex-1">
                <div className="text-[12px]">
                    <span className="font-semibold">{name}</span>
                    <span className={MUTED_TEXT}> · {formatChatTime(messageTime(message))}{message.editedAt ? ` ${tr('messages.edited')}` : ''}</span>
                </div>
                {message.deleted
                    ? <div className={cn('text-[13px] italic', MUTED_TEXT)}>{tr('messages.thisMessageWasDeleted2')}</div>
                    : (
                        <div className="whitespace-pre-wrap break-words text-[13px]">
                            {message.text || <span className={MUTED_TEXT}>{tr('messages.attachmentOrCardOpenInTeams')}</span>}
                            {message.truncated && <span className={MUTED_TEXT}> …</span>}
                        </div>
                    )}
            </div>
        </div>
    );
}

function PostCard({ post, allReplies, store }: { post: ChannelPost; allReplies: ChatMessage[] | undefined; store: MessagingStore }) {
    const [replying, setReplying] = useState(false);
    const message = post.message;
    if (!message) {return null;}
    const replies = allReplies ?? post.latestReplies;
    const hiddenCount = post.replyCount - replies.length;
    return (
        <div data-testid="messages-post" className="mx-4 my-2 rounded-xl border border-[#e0e0e0] p-3 dark:border-[#3c3c3c]">
            <PostMessage message={message} />
            {(replies.length > 0 || hiddenCount > 0) && (
                <div className="mt-2 border-l-2 border-[#e8e8e8] pl-3 dark:border-[#3c3c3c]">
                    {hiddenCount > 0 && (
                        <button type="button" data-testid="messages-show-replies" onClick={() => void store.showReplies(message.id)}
                            className="py-1 text-[12px] font-medium text-[#5b4bdb] hover:underline">
                            {tr('messages.showCountMoreReplies', { count: hiddenCount })}
                        </button>
                    )}
                    {replies.map(reply => <PostMessage key={reply.id} message={reply} compact />)}
                </div>
            )}
            <div className="mt-2">
                {replying ? (
                    <Composer autoFocus disabled={false} placeholder={tr('messages.reply')} testId="messages-reply-input" sendTestId="messages-reply-send"
                        onSend={async text => {
                            const ok = await store.sendToChannel(text, message.id);
                            if (ok) {setReplying(false);}
                            return ok;
                        }} />
                ) : (
                    <button type="button" data-testid="messages-reply-button" onClick={() => setReplying(true)}
                        className="rounded-md px-2 py-1 text-[12px] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2a2a]">{tr('messages.reply2')}</button>
                )}
            </div>
        </div>
    );
}

function ChannelPane({ channel, s, store, isMobile }: { channel: ChannelRef; s: MessagingSnapshot; store: MessagingStore; isMobile: boolean }) {
    const bottom = useRef<HTMLDivElement>(null);
    const team = s.teams.find(t => t.id === channel.teamId);
    const info = team?.channels.find(c => c.id === channel.channelId);
    const newestId = s.posts.at(-1)?.message?.id;
    useEffect(() => { bottom.current?.scrollIntoView?.({ block: 'end' }); }, [newestId]);
    useEffect(() => {
        return startLiveRead({ read: () => store.refreshChannel(), everyMs: CHANNEL_REFRESH_MS, readNow: false }).stop;
    }, [store, channel.teamId, channel.channelId]);
    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="messages-channel-view">
            <div className="flex items-center gap-2 border-b border-[#e0e0e0] px-4 py-2.5 dark:border-[#3c3c3c]">
                {isMobile && <a href={MESSAGES_HASH} className="text-[13px] no-underline">{tr('messages.chats')}</a>}
                <span className="min-w-0 flex-1 truncate" data-testid="messages-chat-title">
                    <span className="text-[15px] font-semibold"># {info?.name ?? tr('messages.channel')}</span>
                    {team && <span className={cn('text-[12px]', MUTED_TEXT)}> · {team.name}</span>}
                </span>
                <button type="button" data-testid="messages-channel-refresh" onClick={() => void store.refreshChannel()} title={tr('common.refresh')}
                    className="rounded-md px-2 py-1 text-[12px] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2a2a]">{tr('common.refresh')}</button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto py-2" data-testid="messages-posts">
                {s.postsNextPage && (
                    <div className="flex justify-center py-1">
                        <button type="button" data-testid="messages-older-posts" disabled={s.postsLoading} onClick={() => void store.loadOlderPosts()}
                            className="rounded-md px-2 py-1 text-[12px] text-[#5b4bdb] hover:underline disabled:opacity-50">{tr('messages.loadOlderPosts')}</button>
                    </div>
                )}
                {s.postsLoading && s.posts.length === 0 && <div className={cn('px-4 py-3 text-[13px]', MUTED_TEXT)}>{tr('messages.loadingPosts')}</div>}
                {!s.postsLoading && s.posts.length === 0 && !s.actionError && <div className={cn('px-4 py-3 text-[13px]', MUTED_TEXT)}>{tr('messages.noPostsYet')}</div>}
                {s.posts.map(post => post.message && (
                    <PostCard key={post.message.id} post={post} allReplies={s.replies[post.message.id]} store={store} />
                ))}
                <div ref={bottom} />
            </div>
            {s.actionError && <div data-testid="messages-error" className="px-4 pb-1 text-[12px] text-[#c42b1c]">{s.actionError}</div>}
            <div className="border-t border-[#e0e0e0] p-3 dark:border-[#3c3c3c]">
                <Composer onSend={text => store.sendToChannel(text)} disabled={!!info?.archived} placeholder={info?.archived ? tr('messages.thisChannelIsArchived') : tr('messages.startANewPost')}
                    testId="messages-post-composer" sendTestId="messages-post-send" />
            </div>
        </div>
    );
}

export function MessagesView({ chatId, store = getMessagingStore(), isMobile = false }: { chatId: string | null; store?: MessagingStore; isMobile?: boolean }) {
    const s = useMessaging(store);
    const bottom = useRef<HTMLDivElement>(null);
    useEffect(() => store.retain(), [store]);
    useEffect(() => {
        if (s.state === MessagingState.READY && !s.conversationsLoaded) {void store.loadConversations();}
    }, [s.state, s.conversationsLoaded, store]);
    useEffect(() => { void store.open(chatId); }, [chatId, store]);
    useEffect(() => { bottom.current?.scrollIntoView?.({ block: 'end' }); }, [s.messages.length, chatId]);

    const open = useMemo(() => s.conversations.find(c => c.id === chatId), [s.conversations, chatId]);
    const typingNames = useMemo(() => {
        const names = new Map(s.messages.map(m => [m.senderId, m.senderName]));
        return Object.keys(s.typing).map(id => names.get(id) || tr('messages.someone'));
    }, [s.typing, s.messages]);
    const [replyTo, setReplyTo] = useState<ChatMessage | undefined>();
    useEffect(() => { setReplyTo(undefined); }, [chatId]);
    /** Who the @ picker offers: everyone who wrote in the loaded part of the chat, newest first. */
    const people = useMemo(() => {
        const seen = new Map<string, MentionCandidate>();
        for (const m of [...s.messages].reverse()) {
            if (!m.fromMe && m.senderId && m.senderName && !seen.has(m.senderId)) {seen.set(m.senderId, { userId: m.senderId, displayName: m.senderName });}
        }
        return [...seen.values()];
    }, [s.messages]);

    const channel = parseChannelRouteId(chatId);
    const chatsReady = s.state === MessagingState.READY;
    if (!chatsReady && s.channelsState !== MessagingState.READY) {
        return <div className="flex h-full" data-testid="messages-view"><NotReady state={s.state} error={s.error} /></div>;
    }

    const list = (
        <div className={cn('flex min-h-0 flex-col border-r border-[#e0e0e0] dark:border-[#3c3c3c]', isMobile ? 'w-full' : 'w-[300px] shrink-0')}>
            <div className="flex items-center justify-between px-4 pt-4 pb-2">
                <h1 className="m-0 text-[18px] font-bold">{tr('messages.messages')}</h1>
                <span className="flex items-center gap-1.5">
                    <span className={cn('text-[11px]', MUTED_TEXT)}>{'Teams'}</span>
                    <NotificationSettings store={store} groups={s.groups} doNotDisturb={s.doNotDisturb} />
                </span>
            </div>
            {chatsReady && <SearchBox store={store} />}
            {chatsReady && s.searchQuery ? (
                <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-testid="messages-search-results">
                    {s.searchLoading && s.searchHits.length === 0 && <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}>{tr('messages.searching')}</div>}
                    {!s.searchLoading && s.searchHits.length === 0 && (
                        <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}>{s.searchError || tr('messages.noSavedMessagesMatch')}</div>
                    )}
                    {s.searchHits.map(h => (
                        <SearchHitRow key={`${h.conversationId}/${h.messageId}`} hit={h} conversation={s.conversations.find(c => c.id === h.conversationId)} />
                    ))}
                </div>
            ) : (
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-testid="messages-list">
                {!chatsReady && <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}><NotReadyText state={s.state} error={s.error} /></div>}
                {chatsReady && !s.conversationsLoaded && <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}>{tr('messages.loadingChats')}</div>}
                {chatsReady && s.conversationsLoaded && s.conversations.length === 0 && <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}>{s.error || tr('messages.noChatsYet')}</div>}
                {s.conversations.map(c => <ConversationRow key={c.id} conversation={c} active={c.id === chatId} />)}
                <TeamsSection teams={s.teams} openId={chatId} loaded={s.teamsLoaded} state={s.channelsState} error={s.teamsError} />
            </div>
            )}
        </div>
    );

    const chat = channel ? (
        <ChannelPane channel={channel} s={s} store={store} isMobile={isMobile} />
    ) : chatId ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="messages-chat">
            <div className="flex items-center gap-2 border-b border-[#e0e0e0] px-4 py-2.5 dark:border-[#3c3c3c]">
                {isMobile && <a href={MESSAGES_HASH} className="text-[13px] no-underline">{tr('messages.chats')}</a>}
                <span className="min-w-0 flex-1 truncate text-[15px] font-semibold" data-testid="messages-chat-title">{open ? conversationTitle(open) : tr('common.chat')}</span>
                {open && (
                    <button type="button" data-testid="messages-mute" onClick={() => void store.setMuted(open.id, !open.muted)}
                        className="rounded-md px-2 py-1 text-[12px] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2a2a]">{open.muted ? tr('messages.unmute') : tr('messages.mute')}</button>
                )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto py-2" data-testid="messages-history">
                {s.messagesLoading && <div className={cn('px-4 py-3 text-[13px]', MUTED_TEXT)}>{tr('messages.loadingMessages')}</div>}
                {s.messages.map((m, i) => {
                    const prev = s.messages[i - 1];
                    const showSender = !prev || prev.senderId !== m.senderId || messageTime(m) - messageTime(prev) > 5 * 60_000;
                    const quoted = m.replyToId ? s.messages.find(q => q.id === m.replyToId) : undefined;
                    return <MessageRow key={m.id} message={m} store={store} showSender={showSender} quoted={quoted} onReply={setReplyTo} />;
                })}
                {typingNames.length > 0 && (
                    <div data-testid="messages-typing" className={cn('px-4 pt-1 text-[12px] italic', MUTED_TEXT)}>
                        {tr('messages.typingNamesAreTyping', { count: typingNames.length, typingNames: typingNames.join(', ') })}
                    </div>
                )}
                <div ref={bottom} />
            </div>
            {s.actionError && <div data-testid="messages-error" className="px-4 pb-1 text-[12px] text-[#c42b1c]">{s.actionError}</div>}
            <div className="border-t border-[#e0e0e0] p-3 dark:border-[#3c3c3c]">
                <Composer onSend={async (text, extras) => { const ok = await store.send(text, extras); if (ok) {setReplyTo(undefined);} return ok; }}
                    onTyping={() => store.typingNow()} disabled={s.messagesLoading}
                    people={people} allowImages replyTo={replyTo} onCancelReply={() => setReplyTo(undefined)} />
            </div>
        </div>
    ) : (
        <div className={cn('m-auto text-[13px]', MUTED_TEXT)}>{tr('messages.pickAChatOrChannel')}</div>
    );

    return (
        <div className="flex h-full min-h-0" data-testid="messages-view">
            {isMobile ? (chatId ? chat : list) : <>{list}{chat}</>}
        </div>
    );
}

/** Unread total for the sidebar badge; `null` while Teams chats are not set up. */
export function useMessagesUnread(store: MessagingStore = getMessagingStore()): number | null {
    const s = useMessaging(store);
    useEffect(() => store.retain(), [store]);
    const chatsOff = s.state === MessagingState.UNSPECIFIED || s.state === MessagingState.NOT_CONFIGURED;
    if (chatsOff && s.channelsState !== MessagingState.READY) {return null;}
    return s.totalUnread || s.conversations.filter(c => c.unread && !c.muted).length;
}
