/**
 * Update Metadata Extraction Module
 *
 * Provides functions for extracting and working with metadata from Yjs updates.
 * This metadata enables efficient sync by allowing clock-based comparisons
 * instead of full content comparisons.
 *
 * ## How It Works
 *
 * Yjs updates contain internal structures with:
 * - **Client ID**: Unique identifier for each editing client
 * - **Clock**: Monotonically increasing counter per client
 *
 * By extracting these values, we can determine:
 * 1. Whether we already have this update (redundancy check)
 * 2. What data a remote peer is missing (differential sync)
 *
 * ## Metadata Fields Stored in Firestore
 *
 * ```typescript
 * {
 *   clientIDs: number[],    // All client IDs in the update
 *   clientClocks: number[], // Per-client clockEnd values (paired with clientIDs)
 *   hasDeletions?: true,    // The update deletes something (omitted when not)
 *
 *   // Storage-backed updates only (see describeStoredUpdate)
 *   structRuns?: number[],  // Flat [client, from, to, ...] clock ranges
 *   deleteSet?: Bytes,      // Its delete-set, as an update without structs
 * }
 * ```
 *
 * Clocks only cover structs, so they can never prove a reader already
 * holds an update's deletions: a document flagged `hasDeletions` is
 * applied even when its clocks are covered (applying is idempotent).
 *
 * @module update-metadata
 */

import * as Y from "yjs";
import * as decoding from "lib0/decoding";
import { UpdateMetadata } from "./types";

/**
 * Maximum number of distinct client IDs to store in metadata.
 * If an update exceeds this, we skip metadata optimization entirely
 * to avoid Firestore document bloat from massive offline merges.
 */
const MAX_METADATA_CLIENTS = 50;

type DeleteSet = ReturnType<typeof Y.decodeUpdate>['ds'];

/**
 * Skips a string, returning its length in UTF-16 units (what Yjs counts).
 *
 * ASCII, i.e. nearly every string in an update, is validated and measured
 * in place. Anything else is decoded by lib0, which rejects invalid UTF-8
 * exactly as it does for Yjs.
 */
function skipString(decoder: decoding.Decoder): number {
    const start = decoder.pos;
    const byteLength = decoding.readVarUint(decoder);
    const { arr, pos } = decoder;
    skipBytes(decoder, byteLength);
    for (let i = pos; i < decoder.pos; i++) {
        if (arr[i] > 0x7f) {
            decoder.pos = start;
            return decoding.readVarString(decoder).length;
        }
    }
    return byteLength;
}

function skipBytes(decoder: decoding.Decoder, byteLength: number): void {
    if (decoder.pos + byteLength > decoder.arr.length) {
        throw new Error("Unexpected end of update");
    }
    decoder.pos += byteLength;
}

/** Skips a struct ID: client and clock. */
function skipID(decoder: decoding.Decoder): void {
    decoding.readVarUint(decoder);
    decoding.readVarUint(decoder);
}

/** Skips a value written by lib0's writeAny. */
function skipAny(decoder: decoding.Decoder): void {
    const type = decoding.readUint8(decoder);
    switch (type) {
        case 127: // undefined
        case 126: // null
        case 121: // false
        case 120: // true
            return;
        case 125: // integer
            decoding.readVarInt(decoder);
            return;
        case 124: // float32
            skipBytes(decoder, 4);
            return;
        case 123: // float64
        case 122: // bigint
            skipBytes(decoder, 8);
            return;
        case 119:
            skipString(decoder);
            return;
        case 118: { // object
            const keys = decoding.readVarUint(decoder);
            for (let i = 0; i < keys; i++) {
                skipString(decoder);
                skipAny(decoder);
            }
            return;
        }
        case 117: { // array
            const values = decoding.readVarUint(decoder);
            for (let i = 0; i < values; i++) {
                skipAny(decoder);
            }
            return;
        }
        case 116: // Uint8Array
            skipBytes(decoder, decoding.readVarUint(decoder));
            return;
        default:
            throw new Error(`Unknown value type ${type}`);
    }
}

/** Skips an Item's content, returning its length in clocks. */
function skipContent(decoder: decoding.Decoder, contentRef: number): number {
    switch (contentRef) {
        case 1: // ContentDeleted
            return decoding.readVarUint(decoder);
        case 2: { // ContentJSON
            const length = decoding.readVarUint(decoder);
            for (let i = 0; i < length; i++) {
                const json = decoding.readVarString(decoder);
                if (json !== "undefined") JSON.parse(json);
            }
            return length;
        }
        case 3: // ContentBinary
            skipBytes(decoder, decoding.readVarUint(decoder));
            return 1;
        case 4: // ContentString
            return skipString(decoder);
        case 5: // ContentEmbed
            JSON.parse(decoding.readVarString(decoder));
            return 1;
        case 6: // ContentFormat
            skipString(decoder);
            JSON.parse(decoding.readVarString(decoder));
            return 1;
        case 7: { // ContentType
            const typeRef = decoding.readVarUint(decoder);
            if (typeRef > 6) throw new Error(`Unknown type ref ${typeRef}`);
            // Only YXmlElement and YXmlHook carry a name
            if (typeRef === 3 || typeRef === 5) skipString(decoder);
            return 1;
        }
        case 8: { // ContentAny
            const length = decoding.readVarUint(decoder);
            for (let i = 0; i < length; i++) {
                skipAny(decoder);
            }
            return length;
        }
        case 9: // ContentDoc
            skipString(decoder);
            // Yjs reads properties of the options: undefined and null throw
            if (decoder.arr[decoder.pos] >= 126) throw new Error("Subdoc without options");
            skipAny(decoder);
            return 1;
        default:
            throw new Error(`Unknown content ref ${contentRef}`);
    }
}

/**
 * Walks the struct section of a V1 update, leaving `decoder` at the
 * delete-set that follows it.
 *
 * Yjs offers no way to the delete-set but `Y.decodeUpdate`, which keeps
 * every struct with its content in one array, and `Y.parseUpdateMeta`
 * still builds each struct (Item, IDs, content, a whole Y.Doc per subdoc
 * reference) only to read its length. This walk allocates nothing for the
 * structs, and still parses what Yjs could reject (UTF-8, JSON, value
 * types), so it accepts no update Yjs refuses. It throws on anything it
 * does not know: callers then ask Yjs.
 *
 * @param clockEnds - Receives each client's end clock, as `Y.parseUpdateMeta`
 *                    reports it in `to`
 * @param onRun - Receives each [from, to) range of contiguous clocks the
 *                update holds; a Skip ends a range
 */
function skipStructs(
    decoder: decoding.Decoder,
    clockEnds?: Map<number, number>,
    onRun?: (client: number, from: number, to: number) => void,
): void {
    const clients = decoding.readVarUint(decoder);
    for (let i = 0; i < clients; i++) {
        const structs = decoding.readVarUint(decoder);
        const client = decoding.readVarUint(decoder);
        let clock = decoding.readVarUint(decoder);
        let runStart = clock;
        for (let j = 0; j < structs; j++) {
            const info = decoding.readUint8(decoder);
            const contentRef = info & 0x1f;
            if (info === 10 || contentRef === 0) { // Skip or GC
                const length = decoding.readVarUint(decoder);
                if (info === 10) {
                    if (clock > runStart) onRun?.(client, runStart, clock);
                    runStart = clock + length;
                }
                clock += length;
                continue;
            }
            if ((info & 0x80) !== 0) skipID(decoder); // origin
            if ((info & 0x40) !== 0) skipID(decoder); // right origin
            if ((info & 0xc0) === 0) { // no origin: the parent is spelled out
                if (decoding.readVarUint(decoder) === 1) {
                    skipString(decoder);
                } else {
                    skipID(decoder);
                }
                if ((info & 0x20) !== 0) skipString(decoder); // parentSub
            }
            clock += skipContent(decoder, contentRef);
        }
        if (structs > 0) clockEnds?.set(client, clock);
        if (clock > runStart) onRun?.(client, runStart, clock);
    }
}

/** Reads the delete-set `decoder` points at, as Yjs does. */
function readDeleteSet(decoder: decoding.Decoder): DeleteSet {
    const ds = Y.createDeleteSet();
    const clients = decoding.readVarUint(decoder);
    for (let i = 0; i < clients; i++) {
        const client = decoding.readVarUint(decoder);
        const ranges = decoding.readVarUint(decoder);
        if (ranges === 0) continue;
        let items = ds.clients.get(client);
        if (items === undefined) {
            items = [];
            ds.clients.set(client, items);
        }
        for (let j = 0; j < ranges; j++) {
            items.push({ clock: decoding.readVarUint(decoder), len: decoding.readVarUint(decoder) });
        }
    }
    return ds;
}

/**
 * The delete-set of a V1 update, without materializing its structs.
 *
 * @throws when Yjs cannot parse the update
 */
export function decodeDeleteSet(update: Uint8Array): DeleteSet {
    try {
        const decoder = decoding.createDecoder(update);
        skipStructs(decoder);
        return readDeleteSet(decoder);
    } catch (e) {
        return Y.decodeUpdate(update).ds;
    }
}

/**
 * The clock ranges an update's structs hold and its delete-set, from one walk
 * that materializes no struct. A range ends at a Skip, so unlike clock ends
 * the ranges show the gaps of a merged update.
 *
 * @param onRun - Receives each [from, to) range, only for an update that
 *                parses whole. Ranges of one client may touch.
 * @returns The delete-set
 * @throws when Yjs cannot parse the update
 */
export function decodeRunsAndDeletions(
    update: Uint8Array,
    onRun: (client: number, from: number, to: number) => void,
): DeleteSet {
    // Held back until the whole update has parsed: a corrupt one proves nothing
    const runs: [number, number, number][] = [];
    try {
        const decoder = decoding.createDecoder(update);
        skipStructs(decoder, undefined, (client, from, to) => runs.push([client, from, to]));
        const ds = readDeleteSet(decoder);
        for (const run of runs) onRun(...run);
        return ds;
    } catch (e) {
        const { structs, ds } = Y.decodeUpdate(update);
        for (const struct of structs) {
            if (struct instanceof Y.Skip) continue;
            const { client, clock } = struct.id;
            onRun(client, clock, clock + struct.length);
        }
        return ds;
    }
}

/**
 * Result of metadata extraction.
 * P1.9 FIX: Distinguishes between empty update and parse error.
 */
export interface MetadataResult {
    metadata: UpdateMetadata[];
    parseError?: boolean;
}

/**
 * Extracts metadata from all clients within a Yjs update.
 * 
 * Parses the internal structure of a Yjs update to extract:
 * - Client IDs
 * - Clock ranges (start and end)
 * 
 * This metadata is used for:
 * - Efficient sync (compare clocks instead of full content)
 * - Deduplication (avoid re-applying already-seen updates)
 * - Debugging and audit trails
 * 
 * P1.9 FIX: Returns result object to distinguish parse errors from empty updates.
 * 
 * @param update - The Yjs update blob to parse
 * @returns Array of metadata objects (backwards compatible). 
 *          Returns empty array on parse error (logs warning).
 * 
 * @example
 * ```typescript
 * const update = Y.encodeStateAsUpdate(doc);
 * const metas = extractAllMetadata(update);
 * // [{ clientID: 1, clockStart: 0, clockEnd: 5 }, ...]
 * ```
 */
export function extractAllMetadata(update: Uint8Array): UpdateMetadata[] {
    try {
        const decoded = Y.decodeUpdate(update);
        const results: UpdateMetadata[] = [];

        if (decoded.structs) {
            // Group by client to compute accurate ranges
            const clientRanges = new Map<number, { start: number; end: number }>();

            for (const struct of decoded.structs) {
                const clientID = struct.id.client;
                const clockStart = struct.id.clock;
                const clockEnd = struct.id.clock + struct.length;

                const existing = clientRanges.get(clientID);
                if (existing) {
                    existing.start = Math.min(existing.start, clockStart);
                    existing.end = Math.max(existing.end, clockEnd);
                } else {
                    clientRanges.set(clientID, { start: clockStart, end: clockEnd });
                }
            }

            // Convert to array
            for (const [clientID, range] of clientRanges) {
                results.push({
                    clientID,
                    clockStart: range.start,
                    clockEnd: range.end
                });
            }
        }

        return results;
    } catch (e) {
        // P1.9 FIX: Log parse error for debugging
        console.warn("Failed to parse update metadata:", e);
        return [];
    }
}

/**
 * Extracts per-client end clocks from a Yjs update without materializing
 * its struct tree.
 *
 * This is the hot-path replacement for `extractAllMetadata` + `clockEnd`:
 * `skipStructs` walks the update without building any struct (`Y.parseUpdateMeta`
 * builds each one, content included, to read its length), which matters when
 * the update is a large merged blob — e.g. the debounced save after a long
 * offline session, or a snapshot-sized diff. The resulting map is identical
 * to the `clockEnd` values `extractAllMetadata` computes from the decoded
 * structs.
 *
 * IMPORTANT: this must NOT be implemented with
 * `Y.encodeStateVectorFromUpdate`. That function answers "what document
 * state does this update produce from scratch" — for any update whose
 * structs do not start at clock 0 (i.e. every mid-life incremental save)
 * the leading gap makes the answer EMPTY, which silently disabled the
 * redundancy-skip metadata on all such updates. The walk (like
 * `parseUpdateMeta`) reports the clocks where the blob's structs end.
 *
 * @param update - The Yjs update blob to parse
 * @returns Map of clientID -> end clock. Empty map on parse error.
 */
export function extractClockEnds(update: Uint8Array): Map<number, number> {
    try {
        const clockEnds = new Map<number, number>();
        skipStructs(decoding.createDecoder(update), clockEnds);
        return clockEnds;
    } catch {
        // Corrupt, or something only Yjs knows how to read: ask Yjs
    }
    try {
        return Y.parseUpdateMeta(update).to;
    } catch (e) {
        console.warn("Failed to extract update clock metadata:", e);
        return new Map();
    }
}

/**
 * Whether a Yjs update carries any deletions.
 *
 * Clock metadata cannot answer this: a deletion adds no struct, so it never
 * moves a state vector. Walks the blob's structs but reads the delete-set
 * only up to its first range, so it is cheap for structs-empty updates such
 * as a merge's `dsUpdate`, whose delete-set may be large.
 *
 * @param update - The Yjs update blob to inspect
 * @returns true when the delete-set is non-empty, or when the blob fails to
 *          parse (claiming deletions only costs a redundant apply)
 */
export function updateHasDeletions(update: Uint8Array): boolean {
    try {
        const decoder = decoding.createDecoder(update);
        skipStructs(decoder);
        const clients = decoding.readVarUint(decoder);
        for (let i = 0; i < clients; i++) {
            decoding.readVarUint(decoder); // client
            // A client with ranges settles it, one without holds nothing
            if (decoding.readVarUint(decoder) > 0) return true;
        }
        return false;
    } catch (e) {
        console.warn("Failed to read update delete-set:", e);
        return true;
    }
}

/**
 * Whether a V1 update carries any deletions, read from its last byte.
 *
 * The delete-set trails a V1 update (see encodeDeleteSet). An empty one is
 * the single byte 0 (no clients); a non-empty one ends with its last
 * range's length, a varUint of at least 1 whose final byte is never 0
 * (Yjs writes no client without ranges and no empty range). Unlike
 * `updateHasDeletions` it costs nothing on a large blob, so the save and
 * push paths can flag every update document they write.
 *
 * @param update - A V1 update as Yjs encodes it
 * @returns true when the delete-set is non-empty
 */
export function updateEndsWithDeletions(update: Uint8Array): boolean {
    return update.byteLength > 0 && update[update.byteLength - 1] !== 0;
}

/**
 * Aggregates a clock-ends map into a Firestore document payload.
 *
 * Same output shape and MAX_METADATA_CLIENTS capping as
 * `aggregateMetadata`, but consumes the map produced by `extractClockEnds`.
 *
 * @param clockEnds - Map of clientID -> end clock
 * @returns Object with aggregated metadata fields, or empty object
 */
export function aggregateClockEnds(clockEnds: Map<number, number>): {
    clientIDs?: number[];
    clientClocks?: number[];
} {
    if (clockEnds.size === 0 || clockEnds.size > MAX_METADATA_CLIENTS) {
        return {};
    }

    const clientIDs: number[] = [];
    const clientClocks: number[] = [];
    for (const [clientID, clock] of clockEnds) {
        clientIDs.push(clientID);
        clientClocks.push(clock);
    }
    return { clientIDs, clientClocks };
}

/**
 * Aggregates metadata from multiple clients into a document payload.
 *
 * Creates a metadata object suitable for storing alongside an update
 * in Firestore, including backwards-compatible single-client fields.
 *
 * @param metas - Array of metadata from extractAllMetadata
 * @returns Object with aggregated metadata fields, or empty object if no metadata
 *
 * @example
 * ```typescript
 * const metas = extractAllMetadata(update);
 * const pkg = {
 *   update: Bytes.fromUint8Array(update),
 *   ...aggregateMetadata(metas)
 * };
 * ```
 */
export function aggregateMetadata(metas: UpdateMetadata[]): {
    clientIDs?: number[];
    clientClocks?: number[];
} {
    if (metas.length === 0) {
        return {};
    }

    // Cap: if too many clients (e.g. massive offline merge with full history),
    // skip metadata optimization entirely. It's cheaper to let Yjs handle
    // the binary merge than to serialize/parse thousands of clock entries.
    if (metas.length > MAX_METADATA_CLIENTS) {
        return {};
    }

    return {
        clientIDs: metas.map(m => m.clientID),
        clientClocks: metas.map(m => m.clockEnd),
    };
}

/**
 * Checks if a local document already contains the data represented by metadata.
 * 
 * Compares the local state vector against update metadata to determine
 * if the update would be redundant (already applied).
 * 
 * @param localSVMap - Map of client IDs to local clock values
 * @param clientIDs - Array of client IDs in the update
 * @param clientClocks - Per-client end clocks, paired with `clientIDs`
 * @returns true if all update data is already in the local document
 * 
 * @example
 * ```typescript
 * const localSV = Y.decodeStateVector(Y.encodeStateVector(doc));
 * if (isUpdateRedundant(localSV, data.clientIDs, data.clientClocks)) {
 *   return; // Skip - already have this data
 * }
 * ```
 */
export function isUpdateRedundant(
    localSVMap: Pick<Map<number, number>, 'get'>,
    clientIDs: number[],
    clientClocks: number[]
): boolean {
    if (clientIDs.length !== clientClocks.length) {
        return false; // Malformed metadata
    }

    for (let i = 0; i < clientIDs.length; i++) {
        const cid = clientIDs[i];
        const localClock = localSVMap.get(cid) || 0;
        if (localClock < clientClocks[i]) {
            return false; // Missing data for this client
        }
    }
    return true;
}

/**
 * Determines whether a diff produced by `Y.encodeStateAsUpdate(doc, serverSV)`
 * actually carries data the server is missing.
 *
 * Yjs always embeds the document's *complete* delete-set in such diffs —
 * state vectors don't cover deletions — so a fully-synced document whose
 * history contains any deletion still produces a non-empty diff. Pushing
 * those no-op diffs writes a spurious update document on every connect.
 *
 * A diff carries new data iff:
 * - it contains any structs (insertions the server lacks), or
 * - its delete-set is not fully covered by the union of the server blobs'
 *   delete-sets (genuine offline deletions).
 *
 * @param diff - Diff produced against the server state vector
 * @param getServerBlobs - Lazily provides all update/history/snapshot blobs
 *                         fetched from the server (only invoked when the
 *                         diff contains no structs)
 * @returns true if the diff should be pushed
 */
export function diffCarriesNewData(diff: Uint8Array, getServerBlobs: () => Uint8Array[]): boolean {
    let localDs: ReturnType<typeof Y.decodeUpdate>['ds'];
    try {
        const decoded = Y.decodeUpdate(diff);
        if (decoded.structs.length > 0) {
            return true;
        }
        localDs = decoded.ds;
    } catch (e) {
        // Unparseable diff — push it and let the server-side consumers decide
        return true;
    }

    // Structs are empty: the diff is push-worthy only if it contains
    // deletions the server doesn't already have.
    return !deleteSetCoveredByBlobs(localDs, getServerBlobs);
}

/**
 * Proves (or fails to prove) that the union of the server blobs' delete-sets
 * covers `localDs`.
 *
 * Blobs are decoded smallest-first with an early exit once coverage is
 * proven. On a long-lived document, the snapshot's delete-set fingerprint
 * (small by construction) almost always proves coverage on its own, so a
 * reconnecting client never decodes the multi-megabyte snapshot or history
 * blobs just to conclude "nothing to push".
 *
 * Coverage is monotone in the union of the server sets, so it is only
 * checked when the next blob would more than double the bytes decoded at
 * the previous check, and once at the end. That always checks before a
 * blob larger than everything decoded so far (the early exit still skips
 * the snapshot), decodes less than twice what checking after every blob
 * would, and bounds the O(|DS|) checks to a logarithmic number: the dozens
 * of tiny pending update documents that sort ahead of the fingerprint no
 * longer cost one full check each.
 *
 * Used by the reconnect push guard both via {@link diffCarriesNewData}
 * (when a diff was already encoded) and directly with a delete-set obtained
 * from `Y.createDeleteSetFromStructStore` — the fast path that avoids
 * encoding an O(document) diff on every clean reconnect.
 *
 * @param localDs - The local document's delete-set
 * @param getServerBlobs - Lazily provides all update/segment/content blobs
 * @returns true when every local deletion is provably on the server
 */
export function deleteSetCoveredByBlobs(
    localDs: ReturnType<typeof Y.decodeUpdate>['ds'],
    getServerBlobs: () => Uint8Array[]
): boolean {
    let serverDs = Y.mergeDeleteSets([]);
    let unmerged: ReturnType<typeof Y.decodeUpdate>['ds'][] = [];
    let decodedBytes = 0;
    let checkedBytes = 0;
    // Only the private accumulator and freshly decoded sets are merged:
    // Y.mergeDeleteSets reuses the input DeleteItems and widens them in
    // place, so localDs must never go in (the caller's set would change,
    // and serverDs stretched over adjacent local deletions would "prove"
    // its own coverage). The merged result is canonical, as
    // deleteSetContains requires.
    const covered = () => {
        if (unmerged.length > 0) {
            serverDs = Y.mergeDeleteSets([serverDs, ...unmerged]);
            unmerged = [];
        }
        checkedBytes = decodedBytes;
        return deleteSetContains(serverDs, localDs);
    };

    // Handles the trivial case (empty local delete-set) without decoding
    // any server blob at all.
    if (covered()) {
        return true;
    }

    const blobs = getServerBlobs().slice().sort((a, b) => a.byteLength - b.byteLength);
    for (const blob of blobs) {
        if (unmerged.length > 0 && decodedBytes + blob.byteLength > 2 * checkedBytes && covered()) {
            return true;
        }
        try {
            unmerged.push(decodeDeleteSet(blob));
        } catch (e) {
            // Corrupted server blob contributes nothing to coverage;
            // worst case we push a redundant (idempotent) diff.
            continue;
        }
        decodedBytes += blob.byteLength;
    }
    return covered();
}

/**
 * Strips from a diff the deletions the server provably holds already.
 *
 * Yjs embeds the document's COMPLETE delete-set in every diff, so pushing
 * a few bytes of offline structs would re-upload every deletion the
 * document has ever seen: an O(delete-set) update document that every
 * online peer integrates and the next delta compaction copies into a
 * history segment.
 *
 * The result keeps the diff's structs section byte for byte and replaces
 * its trailing delete-set with the ranges the server blobs do not prove: a
 * range is dropped only when one range of the blobs' merged delete-set
 * contains it. Merging joins adjacent and overlapping ranges, so that is
 * exactly "the server's union contains it"; a range only partly on the
 * server is kept whole (re-deleting the rest is idempotent).
 *
 * The delete-set is read from the diff itself, right behind its structs,
 * so the split point is the diff's own. When it does not end the diff, and
 * on any error, the diff is returned unchanged. A blob that fails to parse
 * proves nothing, so the result only errs towards pushing more.
 *
 * @param diff - A V1 update, typically `Y.encodeStateAsUpdate(doc, serverSV)`
 * @param getServerBlobs - Lazily provides the server blobs whose delete-sets
 *                         prove coverage (only invoked when the diff
 *                         carries deletions)
 * @returns The diff carrying only the deletions the server lacks, or `diff`
 *          itself when none can be dropped
 */
export function withoutServerDeletions(diff: Uint8Array, getServerBlobs: () => Uint8Array[]): Uint8Array {
    // Nothing to strip: a large first push is not walked to find that out
    if (!updateEndsWithDeletions(diff)) {
        return diff;
    }
    try {
        const decoder = decoding.createDecoder(diff);
        skipStructs(decoder);
        const structsEnd = decoder.pos;
        const diffDs = readDeleteSet(decoder);
        if (diffDs.clients.size === 0 || decoder.pos !== diff.byteLength) {
            return diff;
        }

        // One merge over all blobs: merging them one at a time re-sorts the
        // accumulated set per blob, O(blobs × delete-set). The decoded sets
        // are throwaway, so Y.mergeDeleteSets widening them in place is
        // harmless here.
        const serverDss: ReturnType<typeof Y.decodeUpdate>['ds'][] = [];
        for (const blob of getServerBlobs()) {
            try {
                serverDss.push(decodeDeleteSet(blob));
            } catch (e) {
                // Corrupted server blob contributes nothing to coverage
                continue;
            }
        }
        const missing = deletionsMissingFrom(diffDs, Y.mergeDeleteSets(serverDss));
        if (missing === null) {
            return diff;
        }

        const missingSection = encodeDeleteSet(missing);
        const trimmed = new Uint8Array(structsEnd + missingSection.byteLength);
        trimmed.set(diff.subarray(0, structsEnd));
        trimmed.set(missingSection, structsEnd);
        return trimmed;
    } catch (e) {
        console.warn("Failed to strip server deletions from diff:", e);
        return diff;
    }
}

/**
 * The ranges of `ds` that no single range of `serverDs` contains.
 *
 * @param ds - Delete-set with each client's ranges sorted by clock
 * @param serverDs - Sorted and merged delete-set, as Y.mergeDeleteSets
 *                   returns it
 * @returns The ranges to keep, or null when no range can be dropped
 */
function deletionsMissingFrom(
    ds: ReturnType<typeof Y.decodeUpdate>['ds'],
    serverDs: ReturnType<typeof Y.decodeUpdate>['ds']
): ReturnType<typeof Y.decodeUpdate>['ds'] | null {
    const missing = Y.createDeleteSet();
    let dropped = false;
    ds.clients.forEach((items, client) => {
        const serverItems = serverDs.clients.get(client) || [];
        const kept: typeof items = [];
        let j = 0;
        for (const item of items) {
            // Both lists are sorted: skip server ranges ending before it
            while (j < serverItems.length && serverItems[j].clock + serverItems[j].len <= item.clock) {
                j++;
            }
            const range = serverItems[j];
            if (range !== undefined && range.clock <= item.clock &&
                item.clock + item.len <= range.clock + range.len) {
                dropped = true;
            } else {
                kept.push(item);
            }
        }
        if (kept.length > 0) {
            missing.clients.set(client, kept);
        }
    });
    return dropped ? missing : null;
}

/**
 * Encodes a delete-set exactly as it trails a V1 update: Y.encodeSnapshot
 * writes it with the same writer as Y.encodeStateAsUpdate, followed by the
 * snapshot's state vector (empty here: a single zero byte).
 */
function encodeDeleteSet(ds: ReturnType<typeof Y.decodeUpdate>['ds']): Uint8Array {
    const encoded = Y.encodeSnapshot(Y.createSnapshot(ds, new Map()));
    return encoded.subarray(0, encoded.byteLength - 1);
}

/**
 * Whether every deletion in `ds` lies within one range of `canonicalDs`,
 * which must be sorted and merged the way Y.mergeDeleteSets or
 * Y.createDeleteSetFromStructStore leave it (overlapping AND adjacent
 * ranges joined). Equivalent to
 * `Y.equalDeleteSets(canonicalDs, Y.mergeDeleteSets([canonicalDs, ds]))`,
 * without copying, sorting or mutating either set.
 */
export function deleteSetContains(
    canonicalDs: ReturnType<typeof Y.decodeUpdate>['ds'],
    ds: ReturnType<typeof Y.decodeUpdate>['ds']
): boolean {
    for (const [client, items] of ds.clients) {
        const ranges = canonicalDs.clients.get(client);
        if (ranges === undefined) {
            return false;
        }
        for (let i = 0; i < items.length; i++) {
            const { clock, len } = items[i];
            // Only the last range starting at or before `clock` can contain it
            let lo = 0;
            let hi = ranges.length - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >>> 1;
                if (ranges[mid].clock <= clock) {
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }
            if (hi < 0 || ranges[hi].clock + ranges[hi].len < clock + len) {
                return false;
            }
        }
    }
    return true;
}
