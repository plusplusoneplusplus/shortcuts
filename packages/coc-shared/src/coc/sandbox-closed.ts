/** What a user and an orchestrator are told when a thread's sandbox is gone for good. */
export const SANDBOX_CLOSED_MESSAGE = "This thread's sandbox was closed. Start a new thread to continue.";

/** `Error: Copilot SDK error: Working directory <sandbox folder> does not exist or is not a directory.` */
const MISSING_SANDBOX_DIRECTORY = /^\s*(?:Error:\s*)?(?:[\w .-]*? error:\s*)?Working directory\s+(.+?)\s+does not exist or is not a directory\.?\s*$/i;
const SANDBOX_FOLDER = /[\\/]sandboxes[\\/]sb[0-9a-f]+(?:[\\/]|$)/i;

/** Plain wording for old failures that came from handing a provider a closed sandbox's missing folder. Other text is returned as is. */
export function plainChatFailure<T extends string | undefined | null>(text: T): T | string {
    if (!text) {return text;}
    const match = MISSING_SANDBOX_DIRECTORY.exec(text);
    return match && SANDBOX_FOLDER.test(match[1]) ? SANDBOX_CLOSED_MESSAGE : text;
}

/** True when a failed run's text says only that its sandbox was closed (the plain sentence or the old raw error). */
export function isSandboxClosedFailure(text: string | undefined | null): boolean {
    return !!text && plainChatFailure(text) === SANDBOX_CLOSED_MESSAGE;
}
