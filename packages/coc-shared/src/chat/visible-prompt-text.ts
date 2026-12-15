/**
 * Wraps the server's instructions in the user turn that delivers an ask_user
 * answer submitted after the asking turn ended (built by
 * `buildAskUserResumeMessage` in coc `llm-tools/ask-user-resume.ts`). The
 * model gets the instructions; the user sees only the questions and answers.
 */
export const ASK_USER_RESUME_BLOCK_TAG = 'coc-ask-user-resume';

/**
 * Server-injected blocks the server puts in front of a stored user prompt:
 * the chat-style block, the selected-skills directive, the mode directive and
 * the ask_user resume instructions. They are shown as chips in the transcript
 * but are not what the user typed, so titles and previews must never show
 * them. The conversation search index strips the same blocks in SQL
 * (coc-native `store/search_index.rs`); keep the two lists equal.
 */
export const INJECTED_PROMPT_BLOCK_TAGS = ['chat-style', 'coc-chat-mode', 'selected_skills', ASK_USER_RESUME_BLOCK_TAG] as const;

/**
 * The user's own text from a stored prompt, prompt preview or user turn.
 *
 * Removes the injected blocks at the start of the text, in any order. A text
 * that starts with an injected block but has no closing tag is a preview cut
 * inside the block, so it holds no user text and the result is `''`. A quoted
 * block later in the user's own text is kept.
 */
export function visiblePromptText(text: string | null | undefined): string {
    let remaining = (text ?? '').trimStart();
    for (;;) {
        const tag = INJECTED_PROMPT_BLOCK_TAGS.find(candidate => remaining.startsWith(`<${candidate}>`));
        if (tag === undefined) break;
        const closingTag = `</${tag}>`;
        const closingStart = remaining.indexOf(closingTag, tag.length + 2);
        if (closingStart < 0) return '';
        remaining = remaining.slice(closingStart + closingTag.length).trimStart();
    }
    return remaining.trim();
}

/** Fields a chat title can come from, most explicit first. */
export interface ChatTitleSource {
    customTitle?: string | null;
    title?: string | null;
    promptPreview?: string | null;
}

/**
 * The title to show for a chat: custom title, then generated title, then the
 * user's own prompt text. Returns `''` when none has visible text, so each
 * caller picks its own placeholder.
 */
export function chatDisplayTitle(source: ChatTitleSource | null | undefined): string {
    return source?.customTitle?.trim()
        || source?.title?.trim()
        || visiblePromptText(source?.promptPreview);
}

/** Longest stored prompt preview, in characters. */
export const PROMPT_PREVIEW_MAX_LENGTH = 80;

/**
 * The stored `promptPreview` for a prompt: the user's own text, cut to
 * {@link PROMPT_PREVIEW_MAX_LENGTH} characters. Injected blocks never count,
 * so a long style block can't push the user's words out of the preview.
 */
export function buildPromptPreview(prompt: string | null | undefined): string {
    const text = visiblePromptText(prompt);
    return text.length > PROMPT_PREVIEW_MAX_LENGTH
        ? text.substring(0, PROMPT_PREVIEW_MAX_LENGTH - 3) + '...'
        : text;
}
