/** Request checks and settings that every network's MessagingService methods share. */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    GroupAlerts, NotifyPolicySchema, type ChatImage, type ChatMention, type NotifyPolicy, type UpdateConversationRequest,
} from '@plusplusoneplusplus/coc-api';

/** Which messages notify, as every network's settings file keeps it. */
export interface NotifySettings {
    groups: 'all' | 'mentionsAndReplies' | 'off';
    doNotDisturb: boolean;
}

export function required(value: string, name: string): string {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
}

/** Inline images a send may carry, and the largest one. */
const MAX_IMAGES = 10;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export function mentionsOf(mentions: ChatMention[]): { userId: string; displayName: string }[] {
    return mentions.map(m => ({ userId: required(m.userId, 'mentions.user_id'), displayName: required(m.displayName, 'mentions.display_name') }));
}

/** The image type the bytes start with, or '' when none Teams shows inline. */
export function imageType(data: Uint8Array): string {
    const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b);
    if (starts(0x89, 0x50, 0x4e, 0x47)) {return 'image/png';}
    if (starts(0xff, 0xd8, 0xff)) {return 'image/jpeg';}
    if (starts(0x47, 0x49, 0x46, 0x38)) {return 'image/gif';}
    if (starts(0x52, 0x49, 0x46, 0x46) && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) {return 'image/webp';}
    return '';
}

export function imagesOf(images: ChatImage[]): { data: Buffer; filename: string; mimeType: string }[] {
    if (images.length > MAX_IMAGES) {throw new ConnectError(`at most ${MAX_IMAGES} images`, Code.InvalidArgument);}
    return images.map(({ data, filename, mimeType }) => {
        if (data.length === 0 || data.length > MAX_IMAGE_BYTES) {
            throw new ConnectError('each image must be 1 byte to 10 MB', Code.InvalidArgument);
        }
        return { data: Buffer.from(data), filename: filename || 'image', mimeType };
    });
}

/** The paths of an UpdateConversation, once each has the value it needs. */
export function updatePaths(req: UpdateConversationRequest): Set<string> {
    const paths = new Set(req.updateMask?.paths);
    if (paths.size === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
    for (const path of paths) {
        if (!['read_message_id', 'viewed', 'muted', 'notify_policy'].includes(path)) {
            throw new ConnectError(`field ${path} can't be updated`, Code.InvalidArgument);
        }
        if (path !== 'notify_policy') {required(req.conversationId, 'conversation_id');}
    }
    if (paths.has('read_message_id')) {required(req.readMessageId, 'read_message_id');}
    if (paths.has('viewed') && !req.viewed) {throw new ConnectError('viewed must be true', Code.InvalidArgument);}
    if (paths.has('notify_policy') && !req.notifyPolicy) {throw new ConnectError('notify_policy is required', Code.InvalidArgument);}
    return paths;
}

export function notifySettingsOf({ groups, doNotDisturb }: NotifyPolicy): NotifySettings {
    return { groups: groups === GroupAlerts.ALL ? 'all' : groups === GroupAlerts.OFF ? 'off' : 'mentionsAndReplies', doNotDisturb };
}

export function policyOf(settings: NotifySettings): NotifyPolicy {
    return create(NotifyPolicySchema, {
        groups: settings.groups === 'all' ? GroupAlerts.ALL : settings.groups === 'off' ? GroupAlerts.OFF : GroupAlerts.MENTIONS_AND_REPLIES,
        doNotDisturb: settings.doNotDisturb,
    });
}
