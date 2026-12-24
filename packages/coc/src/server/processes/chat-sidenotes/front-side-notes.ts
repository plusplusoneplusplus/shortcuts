/**
 * What `coc-server` asks this process for when it answers Quick Ask itself
 * (`rust/server/src/services/chat_side_notes.rs` in coc-native): the model's
 * answer to a prompt, with a picture when there is one.
 */
import type { FrontRegistration } from '../../front-events';
import { invokeSideNoteAI, invokeSideNoteVisionAI } from './chat-sidenotes-ai';

export function sideNotesFrontRegistration(): FrontRegistration {
    return {
        queries: {
            'side-note-ask': async ({ prompt, model, image }) => {
                const named = (model as string | null) ?? undefined;
                const result = image
                    ? await invokeSideNoteVisionAI(prompt as string, [image as string], named)
                    : await invokeSideNoteAI(prompt as string, named);
                return result.success ? { response: result.response } : { error: result.error, unavailable: result.unavailable };
            },
        },
    };
}
