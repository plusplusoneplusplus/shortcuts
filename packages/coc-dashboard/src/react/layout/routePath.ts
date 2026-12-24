/**
 * routePath — pure helpers for hash-based SPA routing.
 *
 * The dashboard encodes navigation state in `location.hash`. Route parsers and hash builders all share one contract:
 * strip the leading `#`, split the path on `/`, decode each segment on its own (so an encoded `/` — `%2F` — inside a
 * segment survives), and keep any `?query` metadata separate from the path. Centralizing that contract here keeps
 * generated links round-tripping with the parsers that read them, instead of each helper re-implementing the dance.
 */

/** Remove a single leading `#` from a raw `location.hash` value. */
export function stripHash(hash: string): string {
    return hash.replace(/^#/, '');
}

/** Split a hash's path portion into raw (still-encoded) `/`-delimited segments. */
export function hashSegments(hash: string): string[] {
    return stripHash(hash).split('/');
}

/** Decode a path part, rejecting malformed escapes rather than guessing its value. */
export function decodeSegment(segment: string): string | null {
    try {
        return decodeURIComponent(segment);
    } catch (error) {
        if (error instanceof URIError) return null;
        throw error;
    }
}

/** Encode a single path segment. */
export function encodeSegment(segment: string): string {
    return encodeURIComponent(segment);
}

/**
 * Encode a multi-segment path by encoding each `/`-delimited segment on its own,
 * so literal separators stay while an in-segment `/` becomes `%2F`.
 */
export function encodePath(path: string): string {
    return path.split('/').map(encodeSegment).join('/');
}

/** Decode an array of raw path segments and rejoin them with `/`. */
export function decodePath(segments: string[]): string | null {
    return decodeSegments(segments)?.join('/') ?? null;
}

export function decodeSegments(segments: string[]): string[] | null {
    const result: string[] = [];
    for (const segment of segments) {
        const decoded = decodeSegment(segment);
        if (decoded === null) return null;
        result.push(decoded);
    }
    return result;
}

/** Whether any path part of a hash contains malformed URL encoding. Query values are not path parts. */
export function hasInvalidHashPath(hash: string): boolean {
    return tokenizeHash(hash).segments.some(segment => decodeSegment(segment) === null);
}

/** The owner of a malformed Explorer path, if the workspace itself is readable. */
export function invalidExplorerOwner(hash: string): string | null {
    const { segments } = tokenizeHash(hash);
    if (segments[0] !== 'repos' || !segments[1] || segments[2] !== 'explorer') return null;
    const owner = decodeSegment(segments[1]);
    if (owner === null || !segments.slice(3).some(segment => decodeSegment(segment) === null)) return null;
    return owner;
}

/** The `#repos/{wsId}` prefix shared by every repo-scoped hash builder. */
export function repoHashBase(wsId: string): string {
    return '#repos/' + encodeSegment(wsId);
}

export interface TokenizedHash {
    /** Raw (still-encoded) path segments, split on `/`. */
    segments: string[];
    /** Everything after the first `?`, or null when there is no query. */
    query: string | null;
}

/** Split a hash into its path segments and its `?query` metadata. */
export function tokenizeHash(hash: string): TokenizedHash {
    const cleaned = stripHash(hash);
    const qIndex = cleaned.indexOf('?');
    if (qIndex === -1) {
        return { segments: cleaned.split('/'), query: null };
    }
    return {
        segments: cleaned.slice(0, qIndex).split('/'),
        query: cleaned.slice(qIndex + 1),
    };
}
