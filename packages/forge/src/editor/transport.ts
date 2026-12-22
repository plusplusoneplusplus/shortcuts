import type { BackendToWebviewMessage, WebviewToBackendMessage } from './messages';

/** Handle that unregisters a listener. */
export interface Disposable {
    dispose(): void;
}

export type MessageListener<T> = (message: T) => void;

/** Abstracts the bidirectional message channel between UI and backend */
export interface EditorTransport {
    /** Send a message from backend to the UI */
    postMessage(message: BackendToWebviewMessage): void;

    /** Register a handler for messages coming from the UI */
    onMessage(listener: MessageListener<WebviewToBackendMessage>): Disposable;

    /** Whether the transport is currently connected */
    readonly isConnected: boolean;

    /** Fires when connection state changes */
    onDidChangeConnection?(listener: (connected: boolean) => void): Disposable;
}
