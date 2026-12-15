import { describe, expect, it } from 'vitest';
import { fromJson } from '@bufbuild/protobuf';
import { ChatMode, CreateChatRequestSchema } from '@plusplusoneplusplus/coc-api';
import { chatIdOf, createChatBody } from '../../src/messaging/agent-chat-create';

describe('agent CreateChat', () => {
    it('sends an ask-mode chat that the CreateChat request schema reads', () => {
        const req = fromJson(CreateChatRequestSchema, JSON.parse(createChatBody('hello')));
        expect(req).toMatchObject({ text: 'hello', mode: ChatMode.ASK, projectId: '', repoId: '' });
    });

    it.each([
        [undefined, {}],
        ['ws-global', {}],
        ['global-workspace-00', {}],
        ['group-coc', { projectId: 'group-coc' }],
        ['ws-repo1', { repoId: 'ws-repo1' }],
    ])('targets workspace %s', (workspaceId, target) => {
        const body = JSON.parse(createChatBody('x', workspaceId));
        expect(body).toEqual({ ...target, text: 'x', mode: 'CHAT_MODE_ASK' });
    });

    it('reads the new chat id and rejects answers without one', () => {
        expect(chatIdOf({ chat: { id: 'c1' } })).toBe('c1');
        expect(() => chatIdOf({})).toThrow();
        expect(() => chatIdOf({ chat: { id: ' ' } })).toThrow();
        expect(() => chatIdOf({ id: 'old-shape' })).toThrow();
    });
});
