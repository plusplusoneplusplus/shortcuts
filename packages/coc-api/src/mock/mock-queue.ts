/**
 * Mock CreateChat `task` (the queue enqueue body): reads the chat text, repo
 * and title out of the task, and keeps the task on Chat.queue.
 */
import { create, type JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { CreateChatRequest } from '../gen/coc/v1/chat_pb';
import { QueueTaskSchema, type QueueTask } from '../gen/coc/v1/queue_pb';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The CreateChat request a task enqueue stands for, plus the task to keep on the chat. */
export function taskChatRequest(req: CreateChatRequest): { req: CreateChatRequest; task?: JsonObject } {
    if (!req.task) {return { req };}
    const task = req.task;
    if (!str(task.type)) {throw new ConnectError('Missing required field: type', Code.InvalidArgument);}
    const payload = (task.payload && typeof task.payload === 'object' && !Array.isArray(task.payload) ? task.payload : {}) as JsonObject;
    const text = str(payload.prompt) || str(task.displayName) || str(task.type);
    return {
        req: { ...req, text, title: str(task.displayName) || req.title, repoId: str(task.repoId) || str(payload.workspaceId) || req.repoId },
        task,
    };
}

/** Chat.queue for a chat made from a task. */
export function taskQueue(chatId: string, task: JsonObject): QueueTask {
    return create(QueueTaskSchema, {
        id: chatId, chatId, repoId: str(task.repoId), type: str(task.type), priority: str(task.priority) || 'normal', status: 'running',
        displayName: str(task.displayName), position: -1, details: { ...task, id: chatId, processId: chatId, status: 'running' },
    });
}
