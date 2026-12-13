/**
 * Platform-agnostic interfaces and types for the Markdown Review Editor.
 * CoC dashboard and server-side hosts implement these contracts.
 */

// Message protocol
export {
    // Re-exported reference types
    PromptFileInfo,
    // Message-specific types
    SkillInfo,
    SerializedPredefinedComment,
    WebviewSettings,
    PendingSelection,
    AIInstructionType,
    AskAIContext,
    RecentPrompt,
    RecentItem,
    AIModelOption,
    FollowPromptDialogOptions,
    LineChange,
    // Message unions
    WebviewToBackendMessage,
    BackendToWebviewMessage,
    EditorMessage
} from './messages';

// Transport abstraction
export {
    MessageListener,
    EditorTransport
} from './transport';

// Host abstraction
export {
    EditorHost
} from './host';

// State persistence abstraction
export {
    StateStore
} from './state-store';

export {
    FileStateStore
} from './file-state-store';
