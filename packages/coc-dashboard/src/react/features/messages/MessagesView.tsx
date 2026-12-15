/**
 * Messages: the signed-in user's Teams chats. Chat list on the left, the
 * open chat on the right (newest at the bottom, live), composer with Enter
 * to send. Below the chats, the user's Teams teams and channels; a channel
 * shows its posts with their latest replies, refreshed every 30 seconds.
 * Message text is shown as plain text; provider HTML is never rendered.
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
    GroupAlerts, MessagingState, type ChannelPost, type ChatMessage, type Conversation, type MessageSearchHit, type Team,
} from '@plusplusoneplusplus/coc-api';
import { cn } from '../../ui';
import { messagesChatHash, MESSAGES_HASH } from '../projects-shell/projectsModel';
import {
    channelRouteId, conversationTime, conversationTitle, getMessagingStore, messageTime, parseChannelRouteId, useMessaging,
    type ChannelRef, type MessagingSnapshot, type MessagingStore,
} from './messagingStore';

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
    const preview = last ? `${last.fromMe ? 'You: ' : ''}${last.deleted ? 'This message was deleted' : last.text || 'Attachment'}` : '';
    return (
        <a href={messagesChatHash(conversation.id)} data-testid="messages-conversation"
            className={cn('flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-[#1e1e1e] no-underline hover:bg-[#f0f0f0] dark:text-[#cccccc] dark:hover:bg-[#2a2a2a]',
                active && 'bg-[#e8e8e8] dark:bg-[#323232]')}>
            <Avatar name={title} />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-1.5">
                    <span className={cn('min-w-0 flex-1 truncate', conversation.unread ? 'font-bold' : 'font-medium')}>{title}</span>
                    {conversation.muted && <span title="Muted" className={cn('text-[11px]', MUTED_TEXT)}>🔕</span>}
                    <span className={cn('shrink-0 text-[11px]', MUTED_TEXT)}>{formatChatTime(conversationTime(conversation))}</span>
                </span>
                <span className="flex items-center gap-1.5">
                    <span className={cn('min-w-0 flex-1 truncate text-[12px]', conversation.unread ? 'text-[#1e1e1e] dark:text-[#e0e0e0]' : MUTED_TEXT)}>{preview}</span>
                    {conversation.unread && <span data-testid="messages-unread-dot" aria-label="Unread" className="h-2 w-2 shrink-0 rounded-full bg-[#5b4bdb]" />}
                </span>
            </span>
        </a>
    );
}

function MessageRow({ message, store, showSender }: { message: ChatMessage; store: MessagingStore; showSender: boolean }) {
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(message.text);
    const time = formatChatTime(messageTime(message));
    if (message.deleted) {
        return <div data-testid="messages-message" className={cn('px-4 py-1 text-[13px] italic', MUTED_TEXT)}>This message was deleted.</div>;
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
                        {message.fromMe ? 'You' : message.senderName || 'Someone'} · {time}{message.editedAt ? ' · Edited' : ''}
                    </div>
                )}
                {editing ? (
                    <div className="flex w-[min(480px,70vw)] flex-col gap-1">
                        <textarea data-testid="messages-edit-input" value={draft} onChange={e => setDraft(e.target.value)} rows={3}
                            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void save(); } if (e.key === 'Escape') {setEditing(false);} }}
                            className="w-full resize-none rounded-lg border border-[#c0c0c0] bg-transparent p-2 text-[13px] dark:border-[#4a4a4a]" />
                        <div className="flex justify-end gap-2 text-[12px]">
                            <button type="button" onClick={() => setEditing(false)} className="rounded px-2 py-1 hover:bg-[#eee] dark:hover:bg-[#333]">Cancel</button>
                            <button type="button" onClick={() => void save()} className="rounded bg-[#5b4bdb] px-2 py-1 font-semibold text-white">Save</button>
                        </div>
                    </div>
                ) : (
                    <div className={cn('whitespace-pre-wrap break-words rounded-2xl px-3 py-1.5 text-[13px]',
                        message.fromMe ? 'bg-[#e1effa] text-[#1e1e1e] dark:bg-[#1f3a52] dark:text-[#e8e8e8]' : 'bg-[#f3f3f3] text-[#1e1e1e] dark:bg-[#2b2b2b] dark:text-[#e0e0e0]')}>
                        {message.text || <span className={MUTED_TEXT}>Attachment or card (open in Teams to see it)</span>}
                        {message.truncated && <span className={MUTED_TEXT}> …</span>}
                    </div>
                )}
            </div>
            {!editing && (
                <div className={cn('absolute -top-2 hidden gap-0.5 rounded-md border border-[#e0e0e0] bg-white p-0.5 text-[12px] shadow-sm group-hover:flex dark:border-[#3c3c3c] dark:bg-[#252526]',
                    message.fromMe ? 'right-4' : 'left-4')}>
                    <button type="button" title="Like" aria-label="Like" onClick={() => void store.react(message.id, 'like')} className="rounded px-1.5 py-0.5 hover:bg-[#f0f0f0] dark:hover:bg-[#333]">👍</button>
                    <button type="button" title="Copy" aria-label="Copy" onClick={() => void navigator.clipboard?.writeText(message.text)} className="rounded px-1.5 py-0.5 hover:bg-[#f0f0f0] dark:hover:bg-[#333]">Copy</button>
                    {message.fromMe && <>
                        <button type="button" data-testid="messages-edit" onClick={() => { setDraft(message.text); setEditing(true); }} className="rounded px-1.5 py-0.5 hover:bg-[#f0f0f0] dark:hover:bg-[#333]">Edit</button>
                        <button type="button" data-testid="messages-delete" onClick={() => void store.remove(message.id)} className="rounded px-1.5 py-0.5 text-[#c42b1c] hover:bg-[#f0f0f0] dark:hover:bg-[#333]">Delete</button>
                    </>}
                </div>
            )}
        </div>
    );
}

function Composer({ onSend, onTyping, disabled, placeholder = 'Type a message', testId = 'messages-composer', sendTestId = 'messages-send', autoFocus = false }: {
    onSend: (text: string) => Promise<boolean>;
    onTyping?: () => void;
    disabled: boolean;
    placeholder?: string;
    testId?: string;
    sendTestId?: string;
    autoFocus?: boolean;
}) {
    const [text, setText] = useState('');
    const [sending, setSending] = useState(false);
    const lastTyping = useRef(0);
    const send = async () => {
        if (!text.trim() || sending) {return;}
        setSending(true);
        const ok = await onSend(text);
        setSending(false);
        if (ok) {setText('');}
    };
    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void send();
        }
    };
    return (
        <div className="flex items-end gap-2 rounded-xl border border-[#c8c8c8] px-3 py-2 focus-within:border-[#5b4bdb] dark:border-[#4a4a4a]">
            <textarea data-testid={testId} value={text} disabled={disabled} rows={1} placeholder={placeholder} autoFocus={autoFocus}
                onChange={event => {
                    setText(event.target.value);
                    const now = Date.now();
                    if (onTyping && now - lastTyping.current > TYPING_THROTTLE_MS) { lastTyping.current = now; onTyping(); }
                }}
                onKeyDown={onKeyDown}
                className="max-h-40 min-h-[22px] flex-1 resize-none bg-transparent text-[13px] outline-none" />
            <button type="button" data-testid={sendTestId} disabled={disabled || sending || !text.trim()} onClick={() => void send()}
                className="rounded-lg bg-[#5b4bdb] px-3 py-1 text-[12px] font-semibold text-white disabled:opacity-40">Send</button>
        </div>
    );
}

function NotificationSettings({ store, groups, doNotDisturb }: { store: MessagingStore; groups: GroupAlerts; doNotDisturb: boolean }) {
    const [open, setOpen] = useState(false);
    return (
        <div className="relative">
            <button type="button" data-testid="messages-notify-settings" aria-expanded={open} onClick={() => setOpen(o => !o)}
                title="Notification settings" className="rounded-md px-1.5 py-0.5 text-[13px] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2a2a]">
                {doNotDisturb ? '🔕' : '🔔'}
            </button>
            {open && (
                <div className="absolute right-0 z-10 mt-1 flex w-[230px] flex-col gap-2 rounded-lg border border-[#e0e0e0] bg-white p-3 text-[12px] shadow-lg dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <div className="font-semibold">Desktop notifications</div>
                    <div className={MUTED_TEXT}>Direct messages always notify.</div>
                    <label className="flex flex-col gap-1">
                        <span>Group chats and meetings</span>
                        <select data-testid="messages-group-alerts" value={groups}
                            onChange={e => void store.setNotifyPolicy(Number(e.target.value) as GroupAlerts, doNotDisturb)}
                            className="rounded border border-[#c8c8c8] bg-transparent px-1 py-0.5 dark:border-[#4a4a4a]">
                            <option value={GroupAlerts.MENTIONS_AND_REPLIES}>Mentions and replies</option>
                            <option value={GroupAlerts.ALL}>All messages</option>
                            <option value={GroupAlerts.OFF}>Off</option>
                        </select>
                    </label>
                    <label className="flex items-center gap-2">
                        <input type="checkbox" data-testid="messages-dnd" checked={doNotDisturb}
                            onChange={e => void store.setNotifyPolicy(groups, e.target.checked)} />
                        <span>Do not disturb</span>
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
        ? 'Teams chats are not set up on this server. Set the Teams IC3 region in Settings > Messaging.'
        : state === MessagingState.SIGNED_OUT
            ? 'Sign in to Teams with the Azure CLI (az login) on the server, then reopen Messages.'
            : error || 'Connecting to Teams…';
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
                <span className="min-w-0 flex-1 truncate font-medium">{conversation ? conversationTitle(conversation) : 'Chat'}</span>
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
            <input type="search" data-testid="messages-search" value={text} placeholder="Search messages" aria-label="Search messages"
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
    if (state === MessagingState.NOT_CONFIGURED) {note = 'Add the Teams tenant ID in Settings > Messaging to see your channels.';}
    else if (state === MessagingState.SIGNED_OUT) {note = 'Sign in to Teams in Settings > Messaging to see your channels.';}
    else if (!loaded) {note = 'Loading teams…';}
    else if (error) {note = error;}
    else if (teams.length === 0) {note = 'You are not in any teams.';}
    return (
        <div data-testid="messages-teams" className="mt-2 border-t border-[#e8e8e8] pt-2 dark:border-[#333]">
            <button type="button" onClick={() => setHidden(h => !h)} aria-expanded={!hidden}
                className={cn('flex w-full items-center gap-1 px-2 py-1 text-left text-[11px] font-semibold uppercase tracking-wide', MUTED_TEXT)}>
                <span aria-hidden>{hidden ? '▸' : '▾'}</span> Teams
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
                                {channel.restricted && <span title="Private or shared channel" className={cn('text-[11px]', MUTED_TEXT)}>🔒</span>}
                                {channel.archived && <span className={cn('text-[11px]', MUTED_TEXT)}>Archived</span>}
                            </a>
                        );
                    })}
                </div>
            )))}
        </div>
    );
}

function PostMessage({ message, compact = false }: { message: ChatMessage; compact?: boolean }) {
    const name = message.fromMe ? 'You' : message.senderName || 'Someone';
    return (
        <div data-testid={compact ? 'messages-reply' : 'messages-post-body'} className={cn('flex gap-2.5', compact ? 'py-1' : '')}>
            <Avatar name={message.senderName || name} />
            <div className="min-w-0 flex-1">
                <div className="text-[12px]">
                    <span className="font-semibold">{name}</span>
                    <span className={MUTED_TEXT}> · {formatChatTime(messageTime(message))}{message.editedAt ? ' · Edited' : ''}</span>
                </div>
                {message.deleted
                    ? <div className={cn('text-[13px] italic', MUTED_TEXT)}>This message was deleted.</div>
                    : (
                        <div className="whitespace-pre-wrap break-words text-[13px]">
                            {message.text || <span className={MUTED_TEXT}>Attachment or card (open in Teams to see it)</span>}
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
                            Show {hiddenCount} more {hiddenCount === 1 ? 'reply' : 'replies'}
                        </button>
                    )}
                    {replies.map(reply => <PostMessage key={reply.id} message={reply} compact />)}
                </div>
            )}
            <div className="mt-2">
                {replying ? (
                    <Composer autoFocus disabled={false} placeholder="Reply" testId="messages-reply-input" sendTestId="messages-reply-send"
                        onSend={async text => {
                            const ok = await store.sendToChannel(text, message.id);
                            if (ok) {setReplying(false);}
                            return ok;
                        }} />
                ) : (
                    <button type="button" data-testid="messages-reply-button" onClick={() => setReplying(true)}
                        className="rounded-md px-2 py-1 text-[12px] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2a2a]">↩ Reply</button>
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
        const timer = setInterval(() => {
            if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {void store.refreshChannel();}
        }, CHANNEL_REFRESH_MS);
        return () => clearInterval(timer);
    }, [store, channel.teamId, channel.channelId]);
    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="messages-channel-view">
            <div className="flex items-center gap-2 border-b border-[#e0e0e0] px-4 py-2.5 dark:border-[#3c3c3c]">
                {isMobile && <a href={MESSAGES_HASH} className="text-[13px] no-underline">‹ Chats</a>}
                <span className="min-w-0 flex-1 truncate" data-testid="messages-chat-title">
                    <span className="text-[15px] font-semibold"># {info?.name ?? 'Channel'}</span>
                    {team && <span className={cn('text-[12px]', MUTED_TEXT)}> · {team.name}</span>}
                </span>
                <button type="button" data-testid="messages-channel-refresh" onClick={() => void store.refreshChannel()} title="Refresh"
                    className="rounded-md px-2 py-1 text-[12px] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2a2a]">Refresh</button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto py-2" data-testid="messages-posts">
                {s.postsNextPage && (
                    <div className="flex justify-center py-1">
                        <button type="button" data-testid="messages-older-posts" disabled={s.postsLoading} onClick={() => void store.loadOlderPosts()}
                            className="rounded-md px-2 py-1 text-[12px] text-[#5b4bdb] hover:underline disabled:opacity-50">Load older posts</button>
                    </div>
                )}
                {s.postsLoading && s.posts.length === 0 && <div className={cn('px-4 py-3 text-[13px]', MUTED_TEXT)}>Loading posts…</div>}
                {!s.postsLoading && s.posts.length === 0 && !s.actionError && <div className={cn('px-4 py-3 text-[13px]', MUTED_TEXT)}>No posts yet.</div>}
                {s.posts.map(post => post.message && (
                    <PostCard key={post.message.id} post={post} allReplies={s.replies[post.message.id]} store={store} />
                ))}
                <div ref={bottom} />
            </div>
            {s.actionError && <div data-testid="messages-error" className="px-4 pb-1 text-[12px] text-[#c42b1c]">{s.actionError}</div>}
            <div className="border-t border-[#e0e0e0] p-3 dark:border-[#3c3c3c]">
                <Composer onSend={text => store.sendToChannel(text)} disabled={!!info?.archived} placeholder={info?.archived ? 'This channel is archived' : 'Start a new post'}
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
        return Object.keys(s.typing).map(id => names.get(id) || 'Someone');
    }, [s.typing, s.messages]);

    const channel = parseChannelRouteId(chatId);
    const chatsReady = s.state === MessagingState.READY;
    if (!chatsReady && s.channelsState !== MessagingState.READY) {
        return <div className="flex h-full" data-testid="messages-view"><NotReady state={s.state} error={s.error} /></div>;
    }

    const list = (
        <div className={cn('flex min-h-0 flex-col border-r border-[#e0e0e0] dark:border-[#3c3c3c]', isMobile ? 'w-full' : 'w-[300px] shrink-0')}>
            <div className="flex items-center justify-between px-4 pt-4 pb-2">
                <h1 className="m-0 text-[18px] font-bold">Messages</h1>
                <span className="flex items-center gap-1.5">
                    <span className={cn('text-[11px]', MUTED_TEXT)}>Teams</span>
                    <NotificationSettings store={store} groups={s.groups} doNotDisturb={s.doNotDisturb} />
                </span>
            </div>
            {chatsReady && <SearchBox store={store} />}
            {chatsReady && s.searchQuery ? (
                <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-testid="messages-search-results">
                    {s.searchLoading && s.searchHits.length === 0 && <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}>Searching…</div>}
                    {!s.searchLoading && s.searchHits.length === 0 && (
                        <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}>{s.searchError || 'No saved messages match.'}</div>
                    )}
                    {s.searchHits.map(h => (
                        <SearchHitRow key={`${h.conversationId}/${h.messageId}`} hit={h} conversation={s.conversations.find(c => c.id === h.conversationId)} />
                    ))}
                </div>
            ) : (
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-testid="messages-list">
                {!chatsReady && <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}><NotReadyText state={s.state} error={s.error} /></div>}
                {chatsReady && !s.conversationsLoaded && <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}>Loading chats…</div>}
                {chatsReady && s.conversationsLoaded && s.conversations.length === 0 && <div className={cn('px-2 py-3 text-[13px]', MUTED_TEXT)}>{s.error || 'No chats yet.'}</div>}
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
                {isMobile && <a href={MESSAGES_HASH} className="text-[13px] no-underline">‹ Chats</a>}
                <span className="min-w-0 flex-1 truncate text-[15px] font-semibold" data-testid="messages-chat-title">{open ? conversationTitle(open) : 'Chat'}</span>
                {open && (
                    <button type="button" data-testid="messages-mute" onClick={() => void store.setMuted(open.id, !open.muted)}
                        className="rounded-md px-2 py-1 text-[12px] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2a2a]">{open.muted ? 'Unmute' : 'Mute'}</button>
                )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto py-2" data-testid="messages-history">
                {s.messagesLoading && <div className={cn('px-4 py-3 text-[13px]', MUTED_TEXT)}>Loading messages…</div>}
                {s.messages.map((m, i) => {
                    const prev = s.messages[i - 1];
                    const showSender = !prev || prev.senderId !== m.senderId || messageTime(m) - messageTime(prev) > 5 * 60_000;
                    return <MessageRow key={m.id} message={m} store={store} showSender={showSender} />;
                })}
                {typingNames.length > 0 && (
                    <div data-testid="messages-typing" className={cn('px-4 pt-1 text-[12px] italic', MUTED_TEXT)}>
                        {typingNames.join(', ')} {typingNames.length > 1 ? 'are' : 'is'} typing…
                    </div>
                )}
                <div ref={bottom} />
            </div>
            {s.actionError && <div data-testid="messages-error" className="px-4 pb-1 text-[12px] text-[#c42b1c]">{s.actionError}</div>}
            <div className="border-t border-[#e0e0e0] p-3 dark:border-[#3c3c3c]">
                <Composer onSend={text => store.send(text)} onTyping={() => store.typingNow()} disabled={s.messagesLoading} />
            </div>
        </div>
    ) : (
        <div className={cn('m-auto text-[13px]', MUTED_TEXT)}>Pick a chat or channel.</div>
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
