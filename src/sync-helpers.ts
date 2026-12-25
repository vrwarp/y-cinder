/**
 * Pure helpers extracted from sync.ts.
 *
 * These decide what the client already has and what it must apply: state
 * vector folding, redundancy checks, and blob application. They touch only
 * plain document data, `Bytes` and Yjs — never the Firestore SDK — so they
 * can be unit tested (and therefore mutation tested) without an emulator.
 * Keeping them here rather than private to sync.ts is what makes that
 * possible; sync.ts re-exports nothing and simply imports them.
 */
import { Bytes } from "@firebase/firestore";
import * as Y from "yjs";
import { fromBase64 } from "lib0/buffer";
import { FIREBASE_ORIGINS } from "./types";
import { extractClockEnds, isUpdateRedundant, deleteSetContains, decodeRunsAndDeletions } from "./update-metadata";
import { diffUpdateAsync, isWorkerMergeAvailable } from "./merge-utils";

/**
 * A server item fetched during sync, before it is applied to the local doc.
 *
 * Its blob (`content`, `segment` or `update`) is Firestore `Bytes` when it
 * came inline with the document, or the Uint8Array downloaded from Cloud
 * Storage; read it with {@link blobOf}.
 */
export interface PendingUpdate {
    type: 'snapshot' | 'history' | 'update';
    data: any;
    priority: number;
    /**
     * Marks the main document's delete-set fingerprint, an 'update' item
     * that only carries deletions (see `fingerprintIsRedundant`).
     */
    fingerprint?: boolean;
    /**
     * Marks an update document that is this client's own unacknowledged
     * write: latency compensation lists it among the server's documents,
     * but the server may still reject it.
     */
    unacknowledged?: boolean;
    /**
     * The blob's delete-set, kept by buildServerCoverage from the decode it
     * does anyway: the push guard needs nothing else of the blob (see
     * collectServerBlobs).
     */
    deletions?: ReturnType<typeof Y.decodeUpdate>['ds'];
    /**
     * Marks a storage-backed update whose blob was not downloaded because
     * the doc holds its structs: `data.update` is only its delete-set, and
     * `data.structRuns` tells which clocks the server holds.
     */
    held?: boolean;
}

/**
 * Inline blobs already copied out of their Firestore `Bytes`, keyed by the
 * `Bytes` value.
 */
const inlineBlobs = new WeakMap<Bytes, Uint8Array>();

/**
 * Returns a blob field of fetched document data as a Uint8Array.
 *
 * Blobs initial sync downloads from Cloud Storage stay the Uint8Array they
 * arrive as: wrapping one in `Bytes` costs the SDK a string concatenation
 * per byte (a transient rope ~20-30x the blob size), plus a full copy back
 * out for every reader. Inline `Bytes` are copied out once, and coverage,
 * apply, metadata and the push guard share that copy. The document data
 * itself is left untouched.
 *
 * @param raw - Inline Firestore `Bytes` or a downloaded Uint8Array
 * @returns The blob's bytes
 */
export function blobOf(raw: Bytes | Uint8Array): Uint8Array {
    if (raw instanceof Uint8Array) {
        return raw;
    }
    let blob = inlineBlobs.get(raw);
    if (blob === undefined) {
        blob = raw.toUint8Array();
        inlineBlobs.set(raw, blob);
    }
    return blob;
}

/**
 * Extracts the raw binary blobs from all fetched server items.
 * Used for delete-set coverage checks before pushing a local diff.
 *
 * Items without an inline blob (e.g., a legacy main document carrying only
 * a stateVector) are skipped — missing coverage can only cause a redundant
 * (idempotent) push, never data loss.
 *
 * An item buildServerCoverage already decoded contributes only its
 * deletions, as a structs-empty update (none at all without deletions):
 * the push guard would otherwise materialize every struct of the pending
 * tiers a second time just to read the delete-sets behind them.
 *
 * @param items - Pending updates collected during initial sync
 * @returns Array of update/segment/content blobs
 */
export function collectServerBlobs(items: PendingUpdate[]): Uint8Array[] {
    const blobs: Uint8Array[] = [];
    for (const item of items) {
        if (item.deletions) {
            if (item.deletions.clients.size > 0) {
                blobs.push(encodeDeletionsOnly(item.deletions));
            }
            continue;
        }
        const raw = item.type === 'snapshot' ? item.data.content
            : item.type === 'history' ? item.data.segment
                : item.data.update;
        if (raw) {
            blobs.push(blobOf(raw));
        }
    }
    return blobs;
}

/**
 * Encodes a delete-set as a V1 update without structs: a zero struct count,
 * then the delete-set exactly as Y.encodeSnapshot writes it ahead of the
 * snapshot's state vector (empty here: a single zero byte).
 */
function encodeDeletionsOnly(ds: ReturnType<typeof Y.decodeUpdate>['ds']): Uint8Array {
    const snapshot = Y.encodeSnapshot(Y.createSnapshot(ds, new Map()));
    const update = new Uint8Array(snapshot.byteLength);
    update.set(snapshot.subarray(0, snapshot.byteLength - 1), 1);
    return update;
}

/** Most clock ranges, and delete-set bytes, a pointer describes its blob with. */
const MAX_DESCRIBED_RUNS = 200;
const MAX_DESCRIBED_DELETE_SET = 64 * 1024;

/**
 * Pointer fields that say what a storage-backed update holds, so a client
 * that already has its structs need not download it at every initial sync
 * until a compaction takes it (see heldStoredUpdate).
 *
 * `clientClocks` cannot do that: they give no range starts, which the push
 * guard needs to tell what the server holds, and no deletions.
 *
 * @param update - The V1 update being offloaded
 * @returns The fields, or none when the description would be too large
 */
export function describeStoredUpdate(update: Uint8Array): { structRuns?: number[]; deleteSet?: Bytes } {
    try {
        const structRuns: number[] = [];
        const ds = decodeRunsAndDeletions(update, (client, from, to) => {
            const last = structRuns.length - 3;
            if (last >= 0 && structRuns[last] === client && structRuns[last + 2] === from) {
                structRuns[last + 2] = to;
            } else {
                structRuns.push(client, from, to);
            }
        });
        if (structRuns.length > MAX_DESCRIBED_RUNS * 3) return {};
        const deleteSet = encodeDeletionsOnly(ds);
        if (deleteSet.byteLength > MAX_DESCRIBED_DELETE_SET) return {};
        return { structRuns, deleteSet: Bytes.fromUint8Array(deleteSet) };
    } catch (e) {
        console.warn("Failed to describe a storage-backed update", e);
        return {};
    }
}

/**
 * Whether the local doc holds every struct of a storage-backed update, as
 * its pointer describes it. The pointer's `deleteSet` then stands in for
 * the blob: it is all the doc may lack.
 */
export function heldStoredUpdate(data: any, ydoc: Y.Doc): boolean {
    const runs = data.structRuns;
    if (!Array.isArray(runs) || !data.deleteSet) return false;
    for (let i = 0; i < runs.length; i += 3) {
        if (runs[i + 2] > Y.getState(ydoc.store, runs[i])) return false;
    }
    return true;
}

/**
 * Ensures that the document data has a decoded state vector map cached.
 * P3.1 OPTIMIZATION: Cache decoded state vector to avoid repeated parsing.
 *
 * @param data - Firestore document data containing stateVector
 * @returns The decoded state vector map
 */
export function ensureDecodedSV(data: any): Map<number, number> {
    if (!data._decodedSV) {
        const vector = fromBase64(data.stateVector);
        data._decodedSV = Y.decodeStateVector(vector);
    }
    return data._decodedSV;
}

/**
 * Checks whether the local document already covers a snapshot's state
 * vector, i.e. downloading/applying the snapshot blob would be a no-op.
 *
 * Returns false when the stateVector is missing or malformed, so callers
 * fall back to fetching and applying the content (the safe direction).
 *
 * @param data - Main document data containing a stateVector field
 * @param ydoc - Local Yjs document
 */
export function localCoversSnapshot(data: any, ydoc: Y.Doc): boolean {
    if (!data.stateVector) return false;
    try {
        // Clocks come straight from the store: encoding the local state
        // vector first costs a sort and a round trip over every client the
        // doc ever had, even when the first clock already settles it.
        for (const [client, clock] of ensureDecodedSV(data)) {
            if (Y.getState(ydoc.store, client) < clock) {
                return false;
            }
        }
        return true;
    } catch (e) {
        console.warn("Failed to decode snapshot stateVector", e);
        return false;
    }
}

/**
 * Checks whether the snapshot's fold tail may be all the local document
 * lacks of it, i.e. the tail is worth downloading instead of the snapshot.
 *
 * Compaction publishes the tail (what the fold merged on top of the
 * replaced snapshot) with its base clocks: the replaced snapshot's state
 * vector, restricted to the clients the tail touches. Wherever the local
 * doc is behind the snapshot, that client must be listed at a clock the
 * local doc covers — which is exactly "covers the replaced snapshot".
 *
 * Only a pre-check: the caller applies the tail and re-runs
 * localCoversSnapshot, which alone decides whether the snapshot is still
 * needed (a tail with an internal gap leaves structs pending). A tail
 * bound to another version is ignored: a main-document writer that
 * predates tails bumps the version and leaves the fields behind.
 *
 * Returns false whenever the fields are missing or malformed, so callers
 * download the snapshot (the safe direction).
 *
 * @param data - Main document data
 * @param ydoc - Local Yjs document
 */
export function foldTailMayCatchUp(data: any, ydoc: Y.Doc): boolean {
    if (typeof data.foldTailStoragePath !== 'string' || typeof data.foldTailBaseClocks !== 'string'
        || !data.stateVector || typeof data.version !== 'number' || data.foldTailVersion !== data.version) {
        return false;
    }
    try {
        const baseClocks = Y.decodeStateVector(fromBase64(data.foldTailBaseClocks));
        for (const [client, clock] of ensureDecodedSV(data)) {
            const localClock = Y.getState(ydoc.store, client);
            if (localClock >= clock) continue;
            const baseClock = baseClocks.get(client);
            if (baseClock === undefined || localClock < baseClock) {
                return false;
            }
        }
        return true;
    } catch (e) {
        console.warn("Failed to decode fold tail base clocks", e);
        return false;
    }
}

/**
 * Share of a snapshot the local document already holds, estimated from the
 * two state vectors in O(clients): the sum over the snapshot's clients of
 * min(local clock, snapshot clock), divided by the sum of the snapshot's
 * clocks. On versicle-shaped documents it tracks the share of structs
 * within a percentage point.
 *
 * @param snapshotSV - The snapshot's state vector
 * @param localSV - The local document's state vector
 * @returns A fraction in [0, 1]; 1 for a snapshot without structs
 */
export function snapshotOverlap(snapshotSV: Map<number, number>, localSV: Map<number, number>): number {
    let total = 0;
    let held = 0;
    for (const [client, clock] of snapshotSV) {
        total += clock;
        held += Math.min(localSV.get(client) || 0, clock);
    }
    return total === 0 ? 1 : held / total;
}

/**
 * Below this share of the snapshot held locally, a diff costs more than it
 * saves: computing it walks the whole snapshot, and the structs it leaves
 * are most of the snapshot anyway (e.g. a fresh device that wrote app
 * defaults before its first sync). With the merge worker the main thread
 * only applies the diff, so this only bounds the worker's added latency.
 */
export const SNAPSHOT_DIFF_MIN_OVERLAP = 0.5;

/**
 * The same bound when the diff has to run on the main thread (no Worker,
 * e.g. a CSP that blocks blob workers). The main thread then pays the walk
 * too, and diff + apply only beats applying the whole snapshot from about
 * 60% overlap (measured at 3.3 MB: break-even at 61%, 24% faster at 71%).
 */
export const SNAPSHOT_DIFF_MIN_OVERLAP_MAIN_THREAD = 0.75;

/**
 * Below this size a snapshot is diffed on the main thread even when the
 * merge worker is available: that takes a millisecond or two, far less
 * than starting the worker, which a session on a small document often
 * never needs otherwise.
 */
export const SNAPSHOT_DIFF_WORKER_MIN_BYTES = 64 * 1024;

/**
 * Strips from a downloaded snapshot what the local document already holds.
 *
 * A local doc that is behind the snapshot (another device ran a fold since
 * it last synced) typically holds 90%+ of it. `Y.applyUpdate` of the whole
 * blob decodes every struct and resolves its origins against the store
 * before skipping the ones already held — O(snapshot) main-thread work that
 * grows with document age (~300 ms at 3.3 MB). `Y.diffUpdate` against the
 * local state vector, computed in the merge worker when available, leaves
 * only the missing structs plus the FULL delete set, so applying it reaches
 * the same state: structs the doc parks in pendingStructs lie beyond its
 * state vector and stay in the diff, and local edits made while the diff is
 * computed only add local structs (the diff is then a superset, and
 * applying it is idempotent). The delete set also keeps the result valid
 * as delete-set proof for the push guard (collectServerBlobs).
 *
 * The snapshot's metadata (stateVector, version) is unaffected: coverage
 * and redundancy keep treating the snapshot as [0, stateVector).
 *
 * @param content - The snapshot blob
 * @param data - Main document data carrying the snapshot's stateVector
 * @param ydoc - Local Yjs document the snapshot will be applied to
 * @returns The diff, or `content` itself when the local doc holds too
 *          little of the snapshot for a diff to pay off, or when diffing
 *          fails — the caller then applies the full blob exactly as before,
 *          so corruption still fails (and quarantines) in the apply
 */
export async function diffSnapshotForLocal(content: Uint8Array, data: any, ydoc: Y.Doc): Promise<Uint8Array> {
    if (!data.stateVector) return content;
    try {
        const localSV = Y.encodeStateVector(ydoc);
        const overlap = snapshotOverlap(ensureDecodedSV(data), Y.decodeStateVector(localSV));
        // At 1 the local doc covers the snapshot: it is skipped as redundant
        if (overlap < SNAPSHOT_DIFF_MIN_OVERLAP || overlap === 1) return content;
        if (overlap < SNAPSHOT_DIFF_MIN_OVERLAP_MAIN_THREAD && !isWorkerMergeAvailable()) return content;
        if (content.byteLength < SNAPSHOT_DIFF_WORKER_MIN_BYTES) return Y.diffUpdate(content, localSV);
        return await diffUpdateAsync(content, localSV);
    } catch (e) {
        console.warn("Failed to diff snapshot against the local document; applying it whole", e);
        return content;
    }
}

/** Raises `client`'s clock in `serverSVMap` to `clock` when that is higher. */
function raiseClock(serverSVMap: Map<number, number>, client: number, clock: number): void {
    if (clock > (serverSVMap.get(client) || 0)) {
        serverSVMap.set(client, clock);
    }
}

/**
 * Extracts and aggregates clock values from an update document into the server state vector.
 * Tries stored metadata first, falls back to parsing the update blob.
 * 
 * @param data - Firestore document data containing update and/or metadata
 * @param serverSVMap - Map to populate with client -> clock mappings
 */
export function processUpdateMetadata(data: any, serverSVMap: Map<number, number>): void {
    if (data.clientIDs?.length > 0 && data.clientClocks?.length > 0) {
        data.clientIDs.forEach((cid: number, i: number) => {
            raiseClock(serverSVMap, cid, data.clientClocks[i]);
        });
    } else if (data.update) {
        // Lazy clock extraction — avoids materializing the struct tree of
        // potentially large update blobs (extractClockEnds handles parse
        // errors internally by returning an empty map).
        const clockEnds = extractClockEnds(blobOf(data.update));
        for (const [clientID, clock] of clockEnds) {
            raiseClock(serverSVMap, clientID, clock);
        }
    }
}

/**
 * Extracts clock values from a history segment into the server state vector.
 * Uses stateVector field if present, otherwise parses the segment blob.
 * 
 * @param data - Firestore document data containing history segment
 * @param serverSVMap - Map to populate with client -> clock mappings
 */
export function processHistoryMetadata(data: any, serverSVMap: Map<number, number>): void {
    if (data.stateVector) {
        const map = ensureDecodedSV(data);
        for (const [client, clock] of map.entries()) {
            raiseClock(serverSVMap, client, clock);
        }
    } else if (data.segment) {
        // Lazy clock extraction for history segments, which are large by
        // construction (merged batches of updates).
        const clockEnds = extractClockEnds(blobOf(data.segment));
        for (const [clientID, clock] of clockEnds) {
            raiseClock(serverSVMap, clientID, clock);
        }
    }
}

/**
 * Extracts clock values from the base snapshot into the server state vector.
 * Only uses the stateVector field (snapshots always have this).
 * 
 * @param data - Firestore document data from the main document
 * @param serverSVMap - Map to populate with client -> clock mappings
 */
export function processSnapshotMetadata(data: any, serverSVMap: Map<number, number>): void {
    if (data.stateVector) {
        const map = ensureDecodedSV(data);
        for (const [client, clock] of map.entries()) {
            raiseClock(serverSVMap, client, clock);
        }
    }
}

/**
 * Whether a snapshot's stored state vector may be read as the range
 * [0, sv) the snapshot holds CONTIGUOUSLY — what the initial-sync push
 * guard needs.
 *
 * Only writers that store exactly that set `stateVectorContiguous: true`:
 * the fold (snapshot-mode merge, fee33ab) and squash (a freshly built
 * doc). Snapshots folded by older clients stored the merge's clock ENDS,
 * which claim any gap the merge spans; that stored data outlives the
 * writer fix, so an unmarked vector is not trusted for coverage (see
 * contiguousSnapshotCoverage). The fold and squash replace the whole main
 * document, so an older client's fold drops the marker along with the
 * rest and is distrusted again.
 */
export function snapshotStateVectorIsContiguous(data: any): boolean {
    return data?.stateVectorContiguous === true;
}

/**
 * Folds into `serverSVMap` what a snapshot blob holds contiguously from
 * clock 0, per client (Y.encodeStateVectorFromUpdate stops at the first
 * gap). Used instead of an untrusted stored state vector: O(snapshot), so
 * only for legacy snapshots, until the next fold rewrites them marked.
 */
export function contiguousSnapshotCoverage(content: Uint8Array, serverSVMap: Map<number, number>): void {
    const sv = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(content));
    for (const [client, clock] of sv) {
        const current = serverSVMap.get(client) || 0;
        if (clock > current) {
            serverSVMap.set(client, clock);
        }
    }
}

/**
 * Builds the state vector the initial-sync push diffs against: for each
 * client, the clock up to which the server holds EVERY struct.
 *
 * Unlike the local state vector, this cannot be folded from metadata.
 * Update and history metadata record only END clocks, which cannot tell
 * "the server holds X:[0,11)" from "the server holds X:[5,11)". Reading
 * the end as coverage made the push guard skip X:[0,5) forever, leaving
 * every other client with X:[5,11) parked in pendingStructs. Such gaps
 * appear whenever an update document is written without what precedes
 * it — e.g. a save that commits before initial sync has pushed the doc's
 * pre-existing local content.
 *
 * Each update/history blob therefore contributes the [from, to) ranges
 * its structs hold per client (one walk that builds no struct;
 * `Y.parseUpdateMeta` would report a delta segment merged across a gap as
 * one range), and a range only extends the coverage when
 * it starts within it. The base snapshot counts as [0, sv) and is never
 * parsed — it is O(document) and often not even downloaded; a fold stores
 * as sv only what the snapshot holds contiguously from clock 0 (see
 * mergeUpdatesWithMeta). The update and history tiers are bounded by
 * compaction, so this stays flat as the document ages.
 *
 * @param snapshotSVMap - The base snapshot's state vector (empty if none)
 * @param items - Pending updates collected during initial sync
 * @returns Map of clientID -> clock the server holds contiguously from 0
 */
export function buildServerCoverage(snapshotSVMap: Map<number, number>, items: PendingUpdate[]): Map<number, number> {
    const ranges = new Map<number, [number, number][]>();
    const addRange = (client: number, from: number, to: number) => {
        const clientRanges = ranges.get(client);
        if (clientRanges === undefined) {
            ranges.set(client, [[from, to]]);
        } else {
            clientRanges.push([from, to]);
        }
    };
    for (const item of items) {
        // The fingerprint holds no structs; decoding it would only read
        // its O(delete-set) deletions.
        if (item.fingerprint) continue;
        const raw = item.type === 'history' ? item.data.segment
            : item.type === 'update' ? item.data.update
                : null;
        if (!raw) continue;
        try {
            item.deletions = decodeRunsAndDeletions(blobOf(raw), addRange);
            if (item.held) {
                const runs: number[] = item.data.structRuns;
                for (let i = 0; i < runs.length; i += 3) addRange(runs[i], runs[i + 1], runs[i + 2]);
            }
        } catch (e) {
            // A corrupted blob proves no coverage; worst case we push a
            // redundant (idempotent) diff.
            console.warn("Failed to parse server blob clock ranges", e);
        }
    }

    const coverage = new Map(snapshotSVMap);
    for (const [client, clientRanges] of ranges) {
        let covered = coverage.get(client) || 0;
        clientRanges.sort((a, b) => a[0] - b[0]);
        for (const [from, to] of clientRanges) {
            if (from > covered) break;
            if (to > covered) covered = to;
        }
        if (covered > 0) {
            coverage.set(client, covered);
        }
    }
    return coverage;
}

/**
 * Updates a cached local state vector after an item has been applied.
 *
 * The item's metadata only says which clients it touches; their clocks are
 * re-read from the document instead of folding in the metadata's END
 * clocks. An item that starts past the local clock (a server-side gap) is
 * parked in pendingStructs and does not advance it — folding its end in
 * would make the later item that fills the gap look redundant, and the gap
 * would never close.
 *
 * @param item - The item just applied (or skipped as our own write)
 * @param ydoc - The local Yjs document
 * @param localSVMap - Cached local state vector to update
 */
export function refreshLocalClocks(
    item: Pick<PendingUpdate, 'type' | 'data'>,
    ydoc: Y.Doc,
    localSVMap: Map<number, number>
): void {
    const touched = new Map<number, number>();
    if (item.type === 'snapshot') {
        processSnapshotMetadata(item.data, touched);
    } else if (item.type === 'history') {
        processHistoryMetadata(item.data, touched);
    } else {
        processUpdateMetadata(item.data, touched);
    }
    for (const client of touched.keys()) {
        localSVMap.set(client, Y.getState(ydoc.store, client));
    }
}

/**
 * Re-bases a cached local state vector on the document's real one while
 * structs are parked in pendingStructs.
 *
 * Initial sync updates its cache incrementally after each apply (see
 * `refreshLocalClocks`) instead of re-encoding the state vector every time.
 * A cached clock only holds once Yjs has integrated the item's structs. When
 * a same-client dependency is missing (a later range ordered before the
 * earlier one), the structs wait in pendingStructs and the real state vector
 * does not move. An inflated cache would then judge the document that fills
 * the gap redundant and skip it, so the gap would never close. While anything
 * is pending, the cache is therefore re-based on the real state vector as a
 * backstop; with nothing pending, every cached clock is integrated and the
 * incremental update stands.
 *
 * @param ydoc - Local Yjs document the cache tracks
 * @param localSVMap - Cached local state vector, corrected in place
 */
export function rebaseIfPending(ydoc: Y.Doc, localSVMap: Map<number, number>): void {
    if (ydoc.store.pendingStructs === null) {
        return;
    }
    // Runs once per applied item for as long as anything stays parked, so
    // the clocks are read from the store: encoding the state vector would
    // sort and serialize every client the document ever had, per item.
    const clients = ydoc.store.clients;
    for (const client of localSVMap.keys()) {
        if (!clients.has(client)) localSVMap.delete(client);
    }
    for (const client of clients.keys()) {
        localSVMap.set(client, Y.getState(ydoc.store, client));
    }
}

/**
 * Determines if a pending update is already contained in the local document.
 * Uses clock comparison to avoid re-applying known data.
 * 
 * P1.3 FIX: Now handles history segments with stateVector field.
 * 
 * @param item - The pending update to check
 * @param localSVMap - Local document's state vector, or a lookup of its clocks
 * @returns true if local document already has all data from this item
 */
export function isItemRedundant(item: PendingUpdate, localSVMap: Pick<Map<number, number>, 'get'>): boolean {
    if (item.type === 'snapshot' && item.data.stateVector) {
        const map = ensureDecodedSV(item.data);
        for (const [client, clock] of map) {
            const localClock = localSVMap.get(client) || 0;
            if (clock > localClock) return false;
        }
        return true;
    }

    // P1.3 FIX: Handle history segments with stateVector
    if (item.type === 'history' && item.data.stateVector) {
        // A state vector only spans structs and deletions add none, so it
        // can never prove a segment's deletions are known: a segment that
        // carries any is always applied (idempotent). Only an explicit
        // `false` rules them out: older clients never write the flag, so a
        // segment without it may carry deletions whatever its vector says
        // (a delete-only one's vector is even empty, covered by anything).
        if (item.data.hasDeletions !== false) return false;
        try {
            const map = ensureDecodedSV(item.data);
            for (const [client, clock] of map) {
                const localClock = localSVMap.get(client) || 0;
                if (clock > localClock) return false;
            }
            return true;
        } catch (e) {
            // If stateVector parsing fails, treat as not redundant
            return false;
        }
    }

    if (item.type === 'update') {
        const data = item.data;
        // Same for an update document's clocks (see update-metadata)
        if (data.hasDeletions) return false;
        if (data.clientIDs?.length > 0 && data.clientClocks?.length > 0) {
            return isUpdateRedundant(localSVMap, data.clientIDs, data.clientClocks);
        }
    }

    return false;
}

/**
 * Whether applying the main document's delete-set fingerprint would change
 * nothing: it carries no structs, and every range it deletes is already
 * deleted locally.
 *
 * The fingerprint is the snapshot's WHOLE delete-set, so applying it costs
 * O(delete-set) even when it deletes nothing — Yjs looks up every range and
 * walks every dead struct inside it, which on a document used for years is
 * tens of thousands of structs. A state vector cannot prove deletions (they
 * add no structs), so `isItemRedundant` can never skip it; this proves it
 * against the local delete-set instead. A range at or past the local clock
 * is absent from `localDs`, so the fingerprint is then applied and Yjs
 * keeps that range pending.
 *
 * @param fingerprint - The fingerprint update blob
 * @param localDs - The local delete-set, as built by
 *                  `Y.createDeleteSetFromStructStore` (not modified)
 * @returns true only when the apply is provably a no-op; false when the
 *          blob fails to parse (applying it is the safe direction)
 */
export function fingerprintIsRedundant(
    fingerprint: Uint8Array,
    localDs: ReturnType<typeof Y.decodeUpdate>['ds']
): boolean {
    try {
        const { structs, ds } = Y.decodeUpdate(fingerprint);
        return structs.length === 0 && deleteSetContains(localDs, ds);
    } catch (e) {
        return false;
    }
}

/**
 * The same verdict as {@link fingerprintIsRedundant}, for a caller with no
 * other use for the local delete-set: the fingerprint's ranges are looked
 * up in the struct store directly. Building the delete-set first visits
 * every struct of the document and allocates every deleted range, even
 * when the first range already shows that the apply is needed.
 *
 * @param fingerprint - The fingerprint update blob
 * @param ydoc - The local Yjs document
 * @returns true only when the apply is provably a no-op
 */
export function docHoldsFingerprint(fingerprint: Uint8Array, ydoc: Y.Doc): boolean {
    try {
        const { structs, ds } = Y.decodeUpdate(fingerprint);
        if (structs.length > 0) return false;
        for (const [client, ranges] of ds.clients) {
            const held = ydoc.store.clients.get(client);
            const state = Y.getState(ydoc.store, client);
            for (const { clock, len } of ranges) {
                const end = clock + len;
                if (held === undefined || end > state) return false;
                for (let i = Y.findIndexSS(held, clock); i < held.length && held[i].id.clock < end; i++) {
                    if (!held[i].deleted) return false;
                }
            }
        }
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Whether a finished transaction changed the document, i.e. integrated or
 * deleted any struct. One that did neither left the state vector and the
 * delete-set as they were and called no type observers, so a delete-set
 * read from the struct store during it is still exact afterwards.
 *
 * @param tr - A transaction whose cleanup has run (`afterState` is set)
 */
export function transactionChangedDoc(tr: Y.Transaction): boolean {
    if (tr.deleteSet.clients.size > 0) {
        return true;
    }
    for (const [client, clock] of tr.afterState) {
        if (tr.beforeState.get(client) !== clock) {
            return true;
        }
    }
    return false;
}

/**
 * Applies a pending update to the Yjs document.
 * Handles different update types (snapshot, history, update) appropriately.
 * 
 * @param item - The pending update to apply
 * @param ydoc - Target Yjs document
 * @returns true if update was successfully applied
 */
export function applyItem(item: PendingUpdate, ydoc: Y.Doc): boolean {
    try {
        if (item.type === 'snapshot' && item.data.content) {
            Y.applyUpdate(ydoc, blobOf(item.data.content), FIREBASE_ORIGINS.SNAPSHOT);
            return true;
        } else if (item.type === 'history' && item.data.segment) {
            Y.applyUpdate(ydoc, blobOf(item.data.segment), FIREBASE_ORIGINS.HISTORY);
            return true;
        } else if (item.type === 'update' && item.data.update) {
            Y.applyUpdate(ydoc, blobOf(item.data.update), FIREBASE_ORIGINS.UPDATE);
            return true;
        }
    } catch (e) {
        console.error(`Failed to apply ${item.type}`, e);
    }
    return false;
}
