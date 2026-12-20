/** Generated from coc-native's Rust bindings by build:native:core. Do not edit. */

export const PAGE_TURNS = 30;

export const PROMPT_PREVIEW_MAX_LENGTH = 80;

export const ASK_USER_RESUME_BLOCK_TAG = "coc-ask-user-resume";

export const RALPH_INSTRUCTIONS_BLOCK_TAG = "coc-ralph-instructions";

export const INJECTED_PROMPT_BLOCK_TAGS = ["chat-style","coc-chat-mode","selected_skills","coc-ask-user-resume","coc-ralph-instructions"] as const;

export interface AttachedFileBlock {
  name: string
  /** Empty for an inlined text file. */
  path: string
  /** Empty when the stored block has no MIME type. */
  type: string
  /** Bytes, or -1 when the stored block has no valid size. */
  size: number
  /** Empty when the block names a saved path. */
  content: string
}

export interface ChatTitleSource {
  customTitle?: string | null
  title?: string | null
  promptPreview?: string | null
}

export interface SseFrame {
  event?: string
  data: string
  id?: string
}

export interface SseBuffer {
  frames: Array<SseFrame>
  rest: string
}
