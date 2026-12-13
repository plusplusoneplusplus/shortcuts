/**
 * Exhaustiveness tests for the editor webview message unions.
 */

import { describe, it, expect } from 'vitest';
import { WebviewToBackendMessage, BackendToWebviewMessage } from '../../src/editor';

function assertNever(_value: never): never {
    throw new Error('Unexpected value');
}

describe('Editor types', () => {

    // -----------------------------------------------------------------
    // WebviewToBackendMessage exhaustiveness
    // -----------------------------------------------------------------
    describe('WebviewToBackendMessage', () => {
        it('exhaustive switch compiles over all 34 type values', () => {
            // This function must compile. If a variant is added to the union
            // but not handled, TypeScript will report a type error on the
            // `assertNever` call.
            function handle(msg: WebviewToBackendMessage): string {
                switch (msg.type) {
                    case 'ready': return 'ready';
                    case 'requestState': return 'requestState';
                    case 'addComment': return msg.comment;
                    case 'editComment': return msg.commentId;
                    case 'deleteComment': return msg.commentId;
                    case 'resolveComment': return msg.commentId;
                    case 'reopenComment': return msg.commentId;
                    case 'resolveAll': return 'resolveAll';
                    case 'deleteAll': return 'deleteAll';
                    case 'updateContent': return msg.content;
                    case 'generatePrompt': return msg.promptOptions.format;
                    case 'copyPrompt': return msg.promptOptions.format;
                    case 'sendToChat': return msg.promptOptions.format;
                    case 'sendCommentToChat': return msg.commentId;
                    case 'sendToCLIInteractive': return msg.promptOptions.format;
                    case 'sendToCLIBackground': return msg.promptOptions.format;
                    case 'resolveImagePath': return msg.imgId;
                    case 'openFile': return msg.path;
                    case 'askAI': return msg.context.selectedText;
                    case 'askAIInteractive': return msg.context.selectedText;
                    case 'askAIQueued': return msg.context.selectedText;
                    case 'collapsedSectionsChanged': return msg.collapsedSections.join(',');
                    case 'requestPromptFiles': return 'requestPromptFiles';
                    case 'requestSkills': return 'requestSkills';
                    case 'executeWorkPlan': return msg.promptFilePath;
                    case 'executeWorkPlanWithSkill': return msg.skillName;
                    case 'promptSearch': return 'promptSearch';
                    case 'showFollowPromptDialog': return msg.promptFilePath;
                    case 'followPromptDialogResult': return msg.promptFilePath;
                    case 'copyFollowPrompt': return msg.promptFilePath;
                    case 'updateDocument': return msg.instruction;
                    case 'requestUpdateDocumentDialog': return 'requestUpdateDocumentDialog';
                    case 'requestRefreshPlanDialog': return 'requestRefreshPlanDialog';
                    case 'refreshPlan': return 'refreshPlan';
                    default: return assertNever(msg);
                }
            }

            // Sanity-check that the function is callable
            const msg: WebviewToBackendMessage = { type: 'ready' };
            expect(handle(msg)).toBe('ready');
        });
    });

    // -----------------------------------------------------------------
    // BackendToWebviewMessage exhaustiveness
    // -----------------------------------------------------------------
    describe('BackendToWebviewMessage', () => {
        it('exhaustive switch compiles over all 8 type values', () => {
            function handle(msg: BackendToWebviewMessage): string {
                switch (msg.type) {
                    case 'update': return msg.content;
                    case 'imageResolved': return msg.imgId;
                    case 'scrollToComment': return msg.commentId;
                    case 'promptFilesResponse': return String(msg.promptFiles.length);
                    case 'skillsResponse': return String(msg.skills.length);
                    case 'showFollowPromptDialog': return msg.promptName;
                    case 'showUpdateDocumentDialog': return 'showUpdateDocumentDialog';
                    case 'showRefreshPlanDialog': return 'showRefreshPlanDialog';
                    default: return assertNever(msg);
                }
            }

            const msg: BackendToWebviewMessage = { type: 'showUpdateDocumentDialog' };
            expect(handle(msg)).toBe('showUpdateDocumentDialog');
        });
    });

});
