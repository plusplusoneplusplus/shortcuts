import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';

/** A proto timestamp as an ISO string; undefined when unset. */
export function isoTime(t: Timestamp | undefined): string | undefined {
    return t ? timestampDate(t).toISOString() : undefined;
}
