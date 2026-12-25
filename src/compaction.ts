/**
 * Compaction Module
 *
 * Implements the tiered compaction strategy for managing Yjs updates in Firestore.
 * The compaction system reduces storage costs and sync times by periodically
 * merging small updates into larger, more efficient structures.
 *
 * ## Architecture
 *
 * The storage hierarchy (from most to least compact):
 * ```
 * ┌─────────────────────────────────────────────────┐
 * │  Base Snapshot (Tier 1)                         │
 * │  - Single document with full state              │
 * │  - Target: < 900KB                              │
 * ├─────────────────────────────────────────────────┤
 * │  History Segments (Tier 2)                      │
 * │  - Merged batches of updates                    │
 * │  - Created when snapshot would exceed limit     │
 * ├─────────────────────────────────────────────────┤
 * │  Updates (Tier 3)                               │
 * │  - Individual client updates                    │
 * │  - Compacted when count exceeds threshold       │
 * └─────────────────────────────────────────────────┘
 * ```
 *
 * ## Safety Guarantees
 *
 * - **Atomicity**: All operations happen within Firestore transactions
 * - **Locking**: Distributed lock prevents concurrent compaction
 * - **Retry**: Exponential backoff handles transient failures
 * - **Chunking**: Large data is split to stay under Firestore limits
 * - **Deletion**: Update and history documents are immutable and created
 *   under unique auto IDs, and only a transaction that reads
 *   LOCK_COMPACTION and finds itself the owner deletes them (delta, fold
 *   and stale-epoch cleanup here, the squash in squash.ts). These
 *   transactions delete the refs their queries returned WITHOUT re-reading
 *   them: each deleted document's payload is already in what the
 *   transaction commits (or is stale-epoch data), deleting a missing
 *   document is a no-op, and another deleter committing in between would
 *   have changed the lock and failed our commit. A re-read would cost a
 *   billed read of the full payload and one RPC per document, on every
 *   transaction attempt. A lockless deleter, or IDs that are reused or
 *   rewritten in place, would break this (an existence re-read would not
 *   catch those either). The queries also return this client's own
 *   unacknowledged writes, which a blind delete misses: compaction skips
 *   them (once a squash commits they are stale-epoch data, deleted
 *   unread).
 *
 * @module compaction
 */

import {
    Firestore,
    doc,
    collection,
    Bytes,
    runTransaction,
    query,
    orderBy,
    getDocs,
    getDoc,
    getCountFromServer,
    serverTimestamp,
    deleteField,
    limit,
    DocumentReference,
    QuerySnapshot,
    Timestamp,
} from "@firebase/firestore";
import { ref, deleteObject, getBytes, FirebaseStorage } from "@firebase/storage";
import * as Y from "yjs";
import { fromBase64, toBase64 } from "lib0/buffer";
import {
    blobsReplacedByFold,
    buildDeltaSegmentDoc,
    buildSnapshotResult,
    deleteSetFitsInline,
    deltaSegmentFitsInline,
    effectiveFoldThreshold,
    foldDeleteSetPath,
    foldSnapshotPath,
    foldTailBaseClocks,
    foldTailPath,
    minMergedBytes,
    nextSnapshotVersion,
    planHistoryDoc,
    planUpdateDoc,
    readMainDocState,
    shouldDeferCompaction,
    shouldFoldWithoutUpdates,
    shouldPublishFoldTail,
    shouldRetryCompaction,
    shouldUseDelta,
    updateBlobPath,
} from './compaction-policy';
import { DEFAULTS, FIRESTORE_PATHS, TestHooks } from "./types";
import { wait, calculateBackoff, generateSessionId, writeStateVector } from "./utils";
import { acquireLock, releaseLock } from "./locking";
import { mergeUpdatesWithMetaAsync } from "./merge-utils";
import { uploadBlob, deleteUpdateBlobs, UpdateBlobReclaim } from "./storage-blobs";
import { updateHasDeletions } from "./update-metadata";
import { isPermanentDownloadError } from "./sync-policy";

/**
 * Context required for compaction operations.
 */
export interface CompactionContext {
    /** Firestore instance */
    db: Firestore;
    /** Base document path */
    path: string;
    /** Unique client ID */
    uid: string;
    /** Lock time-to-live in milliseconds */
    lockTTL: number;
    /** Maximum updates to process per compaction */
    compactionLimit: number;
    /** Flag to check if provider is destroyed */
    isDestroyed: () => boolean;
    /** Test hooks for dependency injection */
    testHooks?: TestHooks;
    /** P0.3 FIX: Cached clock offset to pass to locking */
    cachedClockOffset?: number;
    /** Firebase Storage instance */
    storage: FirebaseStorage;
    /**
     * Whether to garbage-collect deleted content when building the snapshot.
     * Defaults to true; see FireProviderConfig.gcCompaction.
     */
    gc?: boolean;
    /**
     * History segments allowed before compaction folds everything into the
     * base snapshot. Below the threshold, compaction runs in DELTA mode
     * (updates -> one history segment, O(new data)); at the threshold it
     * folds (snapshot + history + updates -> new snapshot, O(document)).
     * Defaults to DEFAULTS.HISTORY_FOLD_THRESHOLD; 1 = always fold.
     * Capped at DEFAULTS.MAX_COMPACTION_HISTORY + 1: one fold merges at
     * most MAX_COMPACTION_HISTORY segments.
     */
    historyFoldThreshold?: number;
    /**
     * Set for the cycle squash() runs first. That cycle only has to bring
     * the backlog within the squash transaction's limits: the squash
     * snapshot supersedes the base and every history segment moments
     * later, so a fold that is merely due would be thrown away. It
     * tolerates one segment past historyFoldThreshold instead (the squash
     * deletes them all; should it fail, the next cycle folds).
     */
    beforeSquash?: boolean;
    /**
     * Smallest update backlog worth a cycle, set by the update listener's
     * threshold trigger: fewer pending updates are left for the next
     * crossing unless a fold is due (see shouldDeferCompaction). Defaults
     * to 0, which drains everything (manual and squash compactions).
     */
    minUpdates?: number;
    /**
     * Storage blobs of pointer documents this client's earlier cycles (or
     * its squash) deleted, kept by the provider across cycles: each cycle
     * reclaims them before its own work and leaves its own for the next
     * (see reclaimUpdateBlobs). Without it, a cycle reclaims its own right
     * after its commit. A merged pointer's entry keeps its payload until
     * then (see deleteUpdateBlobs).
     */
    deferredUpdateBlobs?: UpdateBlobReclaim[];
    /**
     * Called (on each attempt) once the cycle holds the lock and has
     * something to compact, before it commits anything. The provider
     * pauses its history listener here, not up front: resuming costs a
     * new query, and of all the clients a threshold crossing triggers,
     * only the lock winner compacts.
     */
    onWorkFound?: () => void;
    /**
     * Test seam: inline cap for the delete-set fingerprint field.
     * Defaults to DEFAULTS.MAX_DELETE_SET_FIELD_BYTES.
     * @internal
     */
    maxDeleteSetFieldBytes?: number;
}

/**
 * Result of a compaction operation.
 */
export interface CompactionResult {
    /** Whether compaction completed successfully */
    success: boolean;
    /** Type of compaction performed */
    type?: 'snapshot' | 'history' | 'none';
    /** Number of updates compacted */
    updatesCompacted: number;
    /** Number of history segments merged */
    historySegmentsMerged: number;
    /** Error if compaction failed */
    error?: Error;
    /** Version number of the snapshot that was replaced (for garbage collection) */
    previousVersion?: number;
}

/** Storage-backed updates one cycle downloads at the same time. */
const MAX_PARALLEL_DOWNLOADS = 6;

/**
 * `Promise.all(items.map(fn))` with at most `limit` calls pending. Rejects
 * with the first failure and starts no further calls after it.
 */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
        while (!failed && next < items.length) {
            const index = next++;
            try {
                results[index] = await fn(items[index]);
            } catch (e) {
                failed = true;
                throw e;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

/**
 * What a committed compaction transaction did: its result, and the
 * documents it deleted (whose Storage blobs the cycle then reclaims).
 */
interface CommittedCompaction {
    result: CompactionResult;
    deletedRefs: DocumentReference[];
}

/**
 * Performs tiered compaction of updates.
 * 
 * The compaction strategy is:
 * 1. Acquire distributed lock (only one client compacts at a time)
 * 2. Fetch current state (base snapshot, history, updates)
 * 3. Try Level 1: Merge everything into base snapshot (if under size limit)
 * 4. Fallback Level 2: Merge updates into history segment
 * 5. Handle oversized updates by chunking into multiple history segments
 * 
 * Uses exponential backoff with jitter for retry on transient failures.
 * 
 * @param ctx - Compaction context
 * @param attempt - Current retry attempt (1-based)
 * @returns Compaction result
 * 
 * @example
 * ```typescript
 * const result = await compact({
 *   db, path, uid,
 *   lockTTL: 60000,
 *   compactionLimit: 500,
 *   isDestroyed: () => false
 * });
 * ```
 */
export async function compact(
    ctx: CompactionContext,
    attempt: number = 1
): Promise<CompactionResult> {
    const { db, path, uid, lockTTL, cachedClockOffset, storage } = ctx;

    // The blobs earlier cycles left for this one: a peer's download that
    // raced their commit has had until now to finish (see
    // reclaimUpdateBlobs). Awaited before the updates are listed, so a
    // pointer re-sent meanwhile has its blob back first (see
    // deleteUpdateBlobs).
    if (ctx.deferredUpdateBlobs) {
        await overdueReclaims.get(ctx.deferredUpdateBlobs);
    }
    if (ctx.deferredUpdateBlobs?.length) {
        // What an unreachable Storage kept from being deleted waits for the
        // next cycle: forgotten here, it would stay in billed Storage for good
        ctx.deferredUpdateBlobs.push(...await deleteUpdateBlobs(storage, ctx.deferredUpdateBlobs.splice(0)));
    }

    // 1. Distributed Gate: Try to become the Leader
    // P0.3 FIX: Pass cached clock offset to avoid re-measuring (saves 3 Firestore ops)
    const hasLock = await acquireLock({ db, path, uid, lockTTL, cachedClockOffset });
    if (!hasLock) {
        return { success: true, type: 'none', updatesCompacted: 0, historySegmentsMerged: 0 };
    }

    const replacedBlobs: string[] = [];
    let failure: unknown;
    try {
        return await runLockedCycle(ctx, replacedBlobs);
    } catch (e) {
        failure = e;
    } finally {
        // Nothing names the replaced blobs any more: deleting them needs no
        // lock, so other clients do not wait for it.
        await Promise.all([
            releaseLock({ db, path, uid }),
            ...replacedBlobs.map(async (oldPath) => {
                try {
                    await deleteObject(ref(storage, oldPath));
                    console.log(`Garbage collected old blob: ${oldPath}`);
                } catch (err) {
                    console.warn(`Failed to garbage collect old blob ${oldPath} for ${path}`, err);
                }
            }),
        ]);
    }

    // Retried once the lock is released (another client may take over
    // during the backoff). The failed cycle has returned, so its O(document)
    // buffers are free while the retry backs off and downloads its own.
    return handleCompactionError(ctx, failure, attempt);
}

/**
 * One attempt at a compaction cycle, run while this client holds the lock.
 * Throws when the attempt fails; compact() then decides about a retry.
 *
 * @param replacedBlobs - Receives the blobs a committed fold replaced, for
 *                        compact() to delete.
 */
async function runLockedCycle(ctx: CompactionContext, replacedBlobs: string[]): Promise<CompactionResult> {
    const { db, path, uid, compactionLimit, testHooks, storage } = ctx;
    const historyFoldThreshold = (ctx.historyFoldThreshold ?? DEFAULTS.HISTORY_FOLD_THRESHOLD) + (ctx.beforeSquash ? 1 : 0);
    // Blobs this cycle uploaded, until a committed main document names them.
    let uncommittedBlobs: string[] = [];
    // The snapshot blob this cycle's transaction tried to commit, if it got that far.
    let attemptedSnapshot: string | null = null;

    try {
        // Fetch work items.
        // Limits are clamped so deletes (updates + history) plus the snapshot
        // write stay within Firestore's 500-op transaction budget. Anything
        // left over is picked up by the next compaction cycle.
        const updateLimit = Math.min(compactionLimit, DEFAULTS.MAX_COMPACTION_UPDATES);
        const updatesQ = query(
            collection(db, path, FIRESTORE_PATHS.UPDATES),
            orderBy('createdAt', 'asc'),
            limit(updateLimit)
        );
        let updatesSnap: QuerySnapshot | null = await getDocs(updatesQ);

        // One row past the cap: it is never merged, it only reveals that
        // history extends beyond what this cycle can fold.
        const historyQ = query(
            collection(db, path, FIRESTORE_PATHS.HISTORY),
            orderBy('startTime', 'asc'),
            limit(DEFAULTS.MAX_COMPACTION_HISTORY + 1)
        );
        // Segment payloads are only merged by a fold, so the fold path
        // fetches them; a delta cycle just counts the segments (STEP 3).
        // With no update documents there is nothing to delta: fetch them
        // now, which also detects a cycle with nothing to do.
        let prefetchedHistory: QuerySnapshot | null = updatesSnap.empty ? await getDocs(historyQ) : null;

        // The number of history segments, for the decisions that need only
        // that: from the prefetched payloads when there are any, otherwise
        // counted (countHistory, one billed read) at most once per cycle.
        let historyCountRead: Promise<number> | null = null;
        const historyCount = (): Promise<number> => historyCountRead ??= prefetchedHistory
            ? Promise.resolve(prefetchedHistory.size)
            : countHistory(db, path, historyFoldThreshold);

        // A threshold-triggered cycle that lost the crossing to another
        // client finds only its leftovers. Skip before the main-document
        // read: with no updates the code below would fold base + history
        // (shouldUseDelta needs updates), and a few would make a tiny
        // segment that brings the next fold closer. A longer history only
        // makes deferring less likely, so history is counted only when an
        // empty one would defer.
        const deferParams = { minUpdates: ctx.minUpdates ?? 0, updateCount: updatesSnap.size, updateLimit, historyFoldThreshold };
        if (shouldDeferCompaction({ ...deferParams, historyCount: 0 })
            && shouldDeferCompaction({ ...deferParams, historyCount: await historyCount() })) {
            return { success: true, type: 'none', updatesCompacted: 0, historySegmentsMerged: 0 };
        }

        if (updatesSnap.empty && prefetchedHistory?.empty) {
            return { success: true, type: 'none', updatesCompacted: 0, historySegmentsMerged: 0 };
        }
        ctx.onWorkFound?.();

        // Only committed documents. The query also returns this client's
        // own writes the server has not acknowledged yet (latency
        // compensation, or a queue held while the write stream is down):
        // deleting one is a no-op on the server, and once it commits it
        // would point to the blob reclaimed below. A later cycle takes it.
        const updateDocs = updatesSnap.docs.filter(uDoc => !uDoc.metadata.hasPendingWrites);

        // Test hook for simulating concurrent modifications
        if (testHooks?.beforeTransaction) {
            await testHooks.beforeTransaction();
        }

        // === STEP 2: Read main-document metadata (base presence + version).
        // The base blob itself is only downloaded on the fold path — delta
        // compaction must not pay O(snapshot) transfer.
        const mainRef = doc(db, path);
        const mainSnap = await getDoc(mainRef);

        const mainState = readMainDocState(mainSnap.exists() ? mainSnap.data() : null);
        const { hasBase, baseStoragePath, currentVersion, currentEpoch } = mainState;
        const baseInline = mainState.baseInline as Bytes | null;

        // Epoch fence: documents written before a squash belong to an
        // unrelated id space. Merging them would permanently poison the
        // snapshot (their structs can never integrate — Yjs parks them as
        // missing dependencies, which also disables GC compaction), so
        // they are deleted without merging.
        const staleRefs: DocumentReference[] = [];
        // The Storage blob of every pointer document read above, by
        // document path: reclaimed once a committed transaction deletes
        // the pointer (see reclaimUpdateBlobs).
        const updateBlobs = new Map<string, UpdateBlobSource>();

        // Use the data already returned by the queries. Update and
        // history documents are immutable (only ever created or deleted),
        // so neither this step nor the commit transaction re-fetches them
        // (see "Deletion" in the module header): that would only double
        // the read cost. Storage-backed payloads are downloaded in parallel,
        // a few at a time: each is about 1 MB or more, and up to
        // MAX_COMPACTION_UPDATES of them sharing one connection can all run
        // into the Storage retry limit together. The first failure aborts
        // the cycle, so it also stops the downloads not started yet.
        const updateResults = await mapWithConcurrency(updateDocs, MAX_PARALLEL_DOWNLOADS, async (uDoc) => {
            const data = uDoc.data() as Record<string, any>;
            const plan = planUpdateDoc(data, currentEpoch);
            const blobPath = updateBlobPath(data);
            if (blobPath !== null) {
                updateBlobs.set(uDoc.ref.path, { blobPath, ownWrite: data.createdBy === uid });
            }

            if (plan.kind === 'stale') {
                staleRefs.push(uDoc.ref);
                return null;
            }
            if (plan.kind === 'storage') {
                try {
                    const storageRef = ref(storage, plan.storagePath);
                    const buffer = await getBytes(storageRef);
                    return {
                        ref: uDoc.ref,
                        data: new Uint8Array(buffer),
                        createdAt: data.createdAt,
                    };
                } catch (e) {
                    // Cannot safely compact around a missing payload: the
                    // same client's later updates (and anything built on
                    // them) would merge past a clock gap, and the result's
                    // state vector (clock ends) would claim the skipped
                    // range — clients would then drop the update document
                    // still holding it as redundant. Abort; a later cycle
                    // retries once the download succeeds.
                    console.error(`Compaction failed to download storage-backed update ${uDoc.id}`, e);
                    throw await blobDownloadError(db, e, uDoc.ref, updateBlobPath, plan.storagePath);
                }
            }
            if (plan.kind === 'inline') {
                return {
                    ref: uDoc.ref,
                    data: (data.update as Bytes).toUint8Array(),
                    createdAt: data.createdAt,
                };
            }
            return null;
        });
        const updatesToProcess = updateResults.filter((u): u is { ref: DocumentReference; data: Uint8Array; createdAt: Timestamp } => u !== null);

        // === STEP 3: Choose compaction mode ===
        //
        // DELTA (the steady-state cycle on aged documents): merge ONLY the
        // pending update documents into one history segment. O(new data)
        // CPU and bandwidth — the multi-MB base snapshot is neither
        // downloaded nor re-uploaded.
        //
        // FOLD (amortized): everything (base + history + updates) merges
        // into a fresh GC'd snapshot. Runs when history has accumulated to
        // the fold threshold, when there is no base yet, or when a delta
        // segment would not fit inline in a Firestore document.
        //
        // The choice needs only how many history segments exist, so they
        // are counted (countHistory), not downloaded: the k-th delta after
        // a fold would otherwise re-download the k segments every client
        // already holds. shouldUseDelta only grows stricter as history
        // grows, so when even an empty history would fold (no base, nothing
        // new, a threshold of 1) the fold is certain and the count skipped.
        const modeParams = { hasBase, updateCount: updatesToProcess.length, historyFoldThreshold };
        const wantDelta = shouldUseDelta({ ...modeParams, historyCount: 0 })
            && shouldUseDelta({ ...modeParams, historyCount: await historyCount() });

        if (wantDelta) {
            const delta = await tryDeltaCompaction({
                db,
                path,
                uid,
                updatesToProcess,
                staleRefs,
                epoch: currentEpoch,
            });
            if (delta !== null) {
                await reclaimUpdateBlobs(ctx, blobsOf(updateBlobs, delta.deletedRefs, updatesToProcess));
                return delta.result;
            }
            // Segment would not fit inline — fall through to a full fold.
        }

        let baseSnapshot = null as Uint8Array | null;
        const loadBase = async (): Promise<void> => {
            if (baseStoragePath) {
                try {
                    // Not named: a const of this block would stay in the frame,
                    // and keep the blob alive, until the cycle ends.
                    baseSnapshot = new Uint8Array(await getBytes(ref(storage, baseStoragePath)));
                } catch (e) {
                    console.error("Compaction failed to download base snapshot from storage", e);
                    // Cannot safely compact without base state
                    throw await blobDownloadError(db, e, mainRef, (data) => readMainDocState(data).baseStoragePath, baseStoragePath);
                }
            } else if (baseInline) {
                baseSnapshot = baseInline.toUint8Array();
            }
        };

        // A fold merges the segments themselves, so it needs their payloads.
        // With updates to merge the fold is certain, so its base downloads
        // meanwhile; without any, the segments decide whether one is due.
        let [historySnaps]: [QuerySnapshot | null, void | null] = await Promise.all([
            prefetchedHistory ?? getDocs(historyQ),
            updatesToProcess.length > 0 ? loadBase() : null,
        ]);
        const historyTruncated = historySnaps.size > DEFAULTS.MAX_COMPACTION_HISTORY;
        const historyDocs = historySnaps.docs.slice(0, DEFAULTS.MAX_COMPACTION_HISTORY);

        const historyToMerge = historyDocs
            .map((hDoc) => {
                const data = hDoc.data() as Record<string, any>;
                const plan = planHistoryDoc(data, currentEpoch);

                if (plan.kind === 'stale') {
                    staleRefs.push(hDoc.ref);
                    return null;
                }
                if (plan.kind === 'merge') {
                    return {
                        ref: hDoc.ref,
                        val: (data.segment as Bytes).toUint8Array(),
                    };
                }
                return null;
            })
            .filter((h): h is { ref: DocumentReference; val: Uint8Array } => h !== null);

        // A fold must merge a per-client prefix of the document. When
        // history extends past what one fold can merge, the pending updates
        // are newer than the segments left behind, so folding them in would
        // leave gaps in the snapshot: its state vector would stop at the
        // first one (see below), the GC rebuild would fail, and every
        // reader would park the structs past the gaps until a later fold.
        // Such a fold takes base + the oldest history only; the updates
        // wait for a later cycle.
        const updatesToFold = historyTruncated ? [] : updatesToProcess;

        // Nothing new to add: a fold would only re-merge base + history at
        // O(document) cost, so unless one is due the cycle ends here (late
        // lock winners, app compact() calls and squash() arrive with
        // nothing pending). So does a fold left with nothing to merge, as
        // the oldest segments all belong to an old epoch: it would upload a
        // snapshot no commit follows. Old-epoch documents are still removed.
        const nothingToFold = updatesToFold.length === 0 && historyToMerge.length === 0;
        if (nothingToFold || (updatesToProcess.length === 0 && !shouldFoldWithoutUpdates({
            hasBase,
            historyCount: historyToMerge.length,
            historyTruncated,
            historyFoldThreshold,
        }))) {
            if (staleRefs.length > 0) {
                const deletedRefs = await deleteStaleEpochDocs(db, path, uid, staleRefs);
                await reclaimUpdateBlobs(ctx, blobsOf(updateBlobs, deletedRefs, updatesToProcess));
                return { success: true, type: 'none' as const, updatesCompacted: staleRefs.length, historySegmentsMerged: 0 };
            }
            return { success: true, type: 'none' as const, updatesCompacted: 0, historySegmentsMerged: 0 };
        }

        // === FOLD: download base, merge all, upload new snapshot ===
        if (updatesToProcess.length === 0) {
            await loadBase();
        }

        // GC (default on) rewrites the merged result so deleted-item content
        // is dropped: without it the snapshot grows with total historical
        // churn instead of live content.
        //
        // The merge also validates the candidate and derives the snapshot
        // metadata (state vector + delete-set fingerprint) — all inside the
        // merge Web Worker when available. At multi-megabyte snapshot sizes
        // those walks cost hundreds of milliseconds; doing them worker-side
        // keeps compaction's main-thread cost near zero. A validation
        // failure rejects, and a corrupted merge must never overwrite the
        // canonical snapshot.
        //
        // The state vector is what the snapshot holds contiguously from
        // clock 0 (snapshot: true), not its clock ends: the push guard
        // reads it as the range [0, sv) the server holds, so a fold that
        // merges across a server-side gap (an update document written
        // without the same client's earlier structs) must not claim the
        // gap, or the client holding the missing range never pushes it.
        const tailSources = [...historyToMerge.map(h => h.val), ...updatesToFold.map(u => u.data)];
        const allContent = [...(baseSnapshot ? [baseSnapshot] : []), ...tailSources];
        const mergedUpdateRefs = updatesToFold.map(u => u.ref);
        const mergedHistoryRefs = historyToMerge.map(h => h.ref);
        const publishTail = baseSnapshot !== null && mainState.baseStateVector !== null;
        // The query results hold every payload once more (the SDK keeps a
        // Bytes field as a binary string): drop them before the merge, where
        // memory peaks, and the uploads.
        updatesSnap = prefetchedHistory = historySnaps = null;
        updateDocs.length = historyDocs.length = 0;
        let candidate: Uint8Array | null;
        let stateVectorB64: string;
        let deleteSetUpdate: Uint8Array | null = null;
        let oversizedDeleteSet: Uint8Array | null = null;
        try {
            // Taken apart right away: a const of this block would stay in the
            // frame, and keep the candidate alive, until the cycle ends.
            let dsUpdate: Uint8Array;
            let stateVector: Uint8Array;
            ({ result: candidate, stateVector, dsUpdate } = await mergeUpdatesWithMetaAsync(allContent, { gc: ctx.gc !== false, snapshot: true }));
            stateVectorB64 = toBase64(stateVector);

            // The structs-empty delete-set fingerprint is stored inline on
            // the main document: it lets clients that already cover the
            // snapshot's state vector skip downloading the blob while still
            // proving their deletions are on the server.
            if (deleteSetFitsInline({
                deleteSetBytes: dsUpdate.byteLength,
                stateVectorB64Length: stateVectorB64.length,
                maxFieldBytes: ctx.maxDeleteSetFieldBytes ?? DEFAULTS.MAX_DELETE_SET_FIELD_BYTES,
                inlineLimit: DEFAULTS.INLINE_UPDATE_LIMIT,
            })) {
                deleteSetUpdate = dsUpdate;
            } else {
                // Too large to inline beside the state vector (very old,
                // deletion-heavy or many-client document). Offload to Cloud
                // Storage instead of dropping it: without a fingerprint
                // every reconnecting client fails the push-guard coverage
                // proof and writes a spurious O(delete-set) update document
                // on every boot, forever.
                oversizedDeleteSet = dsUpdate;
            }
        } catch (decodeErr) {
            throw new Error(
                `Compaction candidate failed validation: ${decodeErr}`
            );
        }

        // The merged inputs are another O(document) copy, and the uploads
        // below can take minutes on a slow link. Only the tail still needs
        // its sources, and the blob reclaim the storage-backed payloads.
        const reclaimable = updatesToProcess.filter(u => updateBlobs.has(u.ref.path));
        baseSnapshot = null;
        for (const inputs of [allContent, updateResults, updatesToProcess, updatesToFold, historyToMerge]) {
            inputs.length = 0;
        }
        if (!publishTail) {
            tailSources.length = 0;
        }

        const nextVersion = nextSnapshotVersion(currentVersion);
        const attemptId = generateSessionId();
        const storagePath = foldSnapshotPath(path, nextVersion, attemptId);

        // Upload candidate blob to Cloud Storage first
        // It is safe to upload first because if transaction fails, it just leaves an orphaned file that nothing
        // names (deleted below, see discardFoldBlobs).
        // The path is unique to this attempt: if we lose the lock while
        // uploading, another client may commit the same version, and a
        // version-derived name would let our late upload replace its blob.
        // The blob is gzipped in the merge worker (about 3x smaller); the
        // metadata above was derived from the raw candidate.
        //
        // The blobs do not depend on each other, so they upload together:
        // the lock is held meanwhile, and a fold that outlives its lease
        // must start over. All of them settle before a failure is thrown,
        // so none is still on its way when the others are discarded.
        const candidateBytes = candidate.byteLength;
        const snapshotUpload = uploadBlob(storage, storagePath, candidate)
            .then(() => { uncommittedBlobs.push(storagePath); });

        const deleteSetStoragePath = oversizedDeleteSet ? foldDeleteSetPath(path, nextVersion, attemptId) : null;
        const deleteSetUpload = oversizedDeleteSet && deleteSetStoragePath
            ? uploadBlob(storage, deleteSetStoragePath, oversizedDeleteSet)
                .then(() => { uncommittedBlobs.push(deleteSetStoragePath); })
            : null;

        // A client that held the replaced snapshot lacks only what this
        // fold merges on top of it. Publish that tail beside the snapshot
        // so such a client can catch up without downloading the snapshot.
        const tailUpload = publishTail && mainState.baseStateVector
            ? publishFoldTail({
                storage,
                storagePath: foldTailPath(path, nextVersion, attemptId),
                sources: tailSources,
                baseStateVector: mainState.baseStateVector,
                snapshotBytes: candidateBytes,
                stateVectorB64Length: stateVectorB64.length,
                inlineDeleteSetBytes: deleteSetUpdate?.byteLength ?? 0,
            })
            : null;

        // Another O(document) buffer the commit does not need
        candidate = null;
        await Promise.allSettled([snapshotUpload, deleteSetUpload, tailUpload]);
        const foldTail = await tailUpload;
        tailSources.length = 0;
        if (foldTail) {
            uncommittedBlobs.push(foldTail.storagePath);
        }
        await snapshotUpload;
        await deleteSetUpload;

        // === STEP 4: Transaction ===
        attemptedSnapshot = storagePath;
        const { result, deletedRefs } = await performCompactionTransaction({
            db,
            path,
            uid,
            verifiedUpdateRefs: mergedUpdateRefs,
            verifiedHistoryRefs: mergedHistoryRefs,
            staleRefs,
            storagePath,
            candidateBytes,
            stateVectorB64,
            deleteSetUpdate,
            deleteSetStoragePath,
            foldTail,
            expectedVersion: currentVersion,
        });
        uncommittedBlobs = [];
        await reclaimUpdateBlobs(ctx, blobsOf(updateBlobs, deletedRefs, reclaimable));

        // Garbage Collect Old Storage Snapshot (and its delete-set and tail blobs,
        // plus any an older client's fold replaced without deleting them).
        // Delete the paths the replaced main document stored: blob names are
        // attempt-unique (and a squash snapshot is named
        // snapshot_e{E}_v{V}_{id}.bin), so they cannot be rebuilt from the
        // version. The transaction verified the version is unchanged, and
        // every writer of these fields bumps it, so they still describe what
        // we replaced.
        if (result.success && result.type === 'snapshot') {
            replacedBlobs.push(...blobsReplacedByFold(mainState, [storagePath, deleteSetStoragePath, foldTail?.storagePath ?? null]));
        }

        return result;

    } catch (e) {
        if (uncommittedBlobs.length > 0) {
            await discardFoldBlobs(ctx, uncommittedBlobs, attemptedSnapshot);
        }
        throw e;
    }
}

/**
 * Deletes the blobs of a fold that failed after uploading them. Their names
 * are unique to the attempt, so nothing else ever reads or deletes them:
 * left alone, every failed attempt kept a whole snapshot in billed Storage
 * forever.
 *
 * A commit that failed here may still have landed (its ack was lost), and
 * the blobs are then the live snapshot. So once a commit was attempted, the
 * server's main document is read first and the blobs go only if it does not
 * name them. That read also rewrites the lock while it is ours: a commit
 * still in flight verifies the lock document it read, and can no longer
 * land after the check.
 *
 * Best effort: a failure only leaves the orphans, and the cycle fails with
 * its own error either way.
 *
 * @param blobPaths - The uploaded blobs
 * @param attemptedSnapshot - The snapshot blob the fold's transaction tried
 *                            to commit, or null when it never started
 */
async function discardFoldBlobs(
    ctx: Pick<CompactionContext, 'db' | 'path' | 'uid' | 'storage'>,
    blobPaths: string[],
    attemptedSnapshot: string | null
): Promise<void> {
    const { db, path, uid, storage } = ctx;
    try {
        if (attemptedSnapshot !== null) {
            const committed = await runTransaction(db, async (transaction) => {
                const lockRef = doc(db, path, FIRESTORE_PATHS.LOCK_COMPACTION);
                const lockSnap = await transaction.get(lockRef);
                const mainSnap = await transaction.get(doc(db, path));
                if (lockSnap.exists() && lockSnap.data().owner === uid) {
                    transaction.update(lockRef, { createdAt: serverTimestamp() });
                }
                return mainSnap.exists() && mainSnap.data().snapshotStoragePath === attemptedSnapshot;
            });
            if (committed) return;
        }
        await Promise.all(blobPaths.map(blobPath => deleteObject(ref(storage, blobPath))));
    } catch (err) {
        console.warn(`Failed to discard the blobs of a failed fold for ${path}`, err);
    }
}

/**
 * Counts history segments for the DELTA/FOLD choice without downloading
 * them. The count stops at the effective fold threshold (every count from
 * there on folds), so it bills one read however long history is.
 *
 * It counts what the fold's history query reads, stale-epoch segments
 * included: a fold that comes sooner for them is still correct, and it
 * deletes them. Only the lock holder creates or deletes segments, so the
 * count holds until this cycle's transaction.
 */
async function countHistory(db: Firestore, path: string, historyFoldThreshold: number): Promise<number> {
    const snap = await getCountFromServer(query(
        collection(db, path, FIRESTORE_PATHS.HISTORY),
        orderBy('startTime', 'asc'),
        limit(effectiveFoldThreshold(historyFoldThreshold))
    ));
    return snap.data().count;
}

/**
 * DELTA compaction: merge the pending update documents into ONE history
 * segment, leaving the base snapshot untouched.
 *
 * Returns null when the merged segment cannot be stored inline in a
 * Firestore document (caller falls back to a full fold, whose snapshot
 * lives in Cloud Storage and has no such limit).
 */
async function tryDeltaCompaction(params: {
    db: Firestore;
    path: string;
    uid: string;
    updatesToProcess: { ref: DocumentReference; data: Uint8Array }[];
    staleRefs: DocumentReference[];
    epoch: number;
}): Promise<CommittedCompaction | null> {
    const { db, path, uid, updatesToProcess, staleRefs, epoch } = params;
    const updates = updatesToProcess.map(u => u.data);

    // With an offloaded update pending no segment can fit: leave the
    // backlog to the fold instead of merging it once more for nothing.
    if (!deltaSegmentFitsInline(minMergedBytes(updates), 0, DEFAULTS.INLINE_UPDATE_LIMIT)) {
        return null;
    }

    // Merge + validate + derive the segment's state vector (clock ends per
    // client — what the sync layer's redundancy checks consume). gc is
    // intentionally off: a partial merge references structs that live in
    // the base snapshot, so a GC rebuild would find missing dependencies
    // and fall back to the plain merge anyway — no point paying for the
    // attempt.
    const merged = await mergeUpdatesWithMetaAsync(updates, { gc: false });

    const segmentB64Sv = toBase64(merged.stateVector);

    if (!deltaSegmentFitsInline(merged.result.byteLength, segmentB64Sv.length, DEFAULTS.INLINE_UPDATE_LIMIT)) {
        return null;
    }

    // The state vector cannot show deletions; flag them so readers never
    // skip this segment as covered (see buildDeltaSegmentDoc).
    const hasDeletions = updateHasDeletions(merged.dsUpdate);

    // Outside the transaction body, which the SDK re-runs: the segment
    // keeps its id across runs, and the payload is converted once.
    const segmentRef = doc(collection(db, path, FIRESTORE_PATHS.HISTORY));
    const segment = Bytes.fromUint8Array(merged.result);
    const committed: CommittedCompaction = {
        result: {
            success: true,
            type: 'history' as const,
            updatesCompacted: updatesToProcess.length,
            historySegmentsMerged: 0,
        },
        deletedRefs: [...updatesToProcess.map(u => u.ref), ...staleRefs],
    };
    let isRerun = false;

    return await runTransaction(db, async (transaction) => {
        // A re-run follows a rejected commit, or one that landed but whose
        // response was lost. Committing the latter again would write a
        // second copy of the segment, or move the first one's startTime.
        if (isRerun && (await transaction.get(segmentRef)).exists()) {
            return committed;
        }
        isRerun = true;

        // Kill switch: bail if the lock was lost (another client may be
        // mid-fold and about to delete the same update documents).
        const lockRef = doc(db, path, FIRESTORE_PATHS.LOCK_COMPACTION);
        const lockSnap = await transaction.get(lockRef);
        if (!lockSnap.exists() || lockSnap.data().owner !== uid) {
            throw new Error("Lock lost or expired during compaction phase - Aborting write.");
        }

        transaction.set(segmentRef, {
            ...buildDeltaSegmentDoc({ stateVectorB64: segmentB64Sv, hasDeletions, uid, epoch }),
            segment,
            startTime: serverTimestamp(),
        });
        // Deleted without re-reading: the segment holds every one of them,
        // and only lock holders delete update documents (see "Deletion" in
        // the module header).
        updatesToProcess.forEach(u => transaction.delete(u.ref));
        staleRefs.forEach(ref => transaction.delete(ref));

        console.log(`Delta-compacted ${updatesToProcess.length} updates into history segment (${merged.result.byteLength} bytes)`);

        return committed;
    });
}

/** A fold's published tail, as stored on the main document. */
interface FoldTail {
    /** Cloud Storage path of the tail blob */
    storagePath: string;
    /** Base64 base clocks of the tail (see foldTailBaseClocks) */
    baseClocks: string;
}

/**
 * Publishes a fold's tail: everything the fold merges on top of the base
 * (its history segments and update documents, un-GC'd) as one blob.
 *
 * A fold deletes its sources, so afterwards the data a lagging client
 * lacks exists only inside the new snapshot — multi-MB on an aged
 * document, and growing with its age. A client that held the replaced
 * snapshot (typically a device that was away while another one crossed a
 * fold) lacks only this tail, a few percent of the snapshot, and the sync
 * layer downloads it instead (see foldTailMayCatchUp).
 *
 * Uploaded before the commit, like the snapshot, so the pointer never
 * names a missing blob. Never throws: the tail is a shortcut, and a fold
 * without one is complete — readers then download the snapshot.
 *
 * @returns The tail's main-document fields, or null when none is published.
 */
async function publishFoldTail(params: {
    storage: FirebaseStorage;
    storagePath: string;
    sources: Uint8Array[];
    baseStateVector: string;
    snapshotBytes: number;
    stateVectorB64Length: number;
    inlineDeleteSetBytes: number;
}): Promise<FoldTail | null> {
    const { storage, storagePath, sources, baseStateVector, snapshotBytes, stateVectorB64Length, inlineDeleteSetBytes } = params;

    if (sources.length === 0) {
        return null;
    }
    const budget = { snapshotBytes, stateVectorB64Length, inlineDeleteSetBytes, inlineLimit: DEFAULTS.INLINE_UPDATE_LIMIT };
    // Not even the smallest tail these sources can make would be published
    // (the first folds, or a large import): skip the merge.
    if (!shouldPublishFoldTail({ ...budget, tailBytes: minMergedBytes(sources), tailFieldsLength: storagePath.length })) {
        return null;
    }
    try {
        // gc off, as for a delta segment: the tail references structs that
        // live in the base. The merge also validates it and yields the
        // clients it touches, worker-side.
        const tail = await mergeUpdatesWithMetaAsync(sources, { gc: false });
        const baseClocks = toBase64(writeStateVector(foldTailBaseClocks(
            Y.decodeStateVector(fromBase64(baseStateVector)),
            Y.decodeStateVector(tail.stateVector),
        )));
        if (!shouldPublishFoldTail({
            ...budget,
            tailBytes: tail.result.byteLength,
            tailFieldsLength: baseClocks.length + storagePath.length,
        })) {
            return null;
        }
        await uploadBlob(storage, storagePath, tail.result);
        return { storagePath, baseClocks };
    } catch (e) {
        console.warn(`Failed to publish fold tail ${storagePath}; readers will download the snapshot`, e);
        return null;
    }
}

/**
 * Performs the actual compaction within a Firestore transaction.
 *
 * Verifies the version and deletes processed documents.
 */
async function performCompactionTransaction(params: {
    db: Firestore;
    path: string;
    uid: string;
    verifiedUpdateRefs: DocumentReference[];
    verifiedHistoryRefs: DocumentReference[];
    staleRefs: DocumentReference[];
    storagePath: string;
    candidateBytes: number;
    stateVectorB64: string;
    deleteSetUpdate: Uint8Array | null;
    deleteSetStoragePath: string | null;
    foldTail: FoldTail | null;
    expectedVersion: number;
}): Promise<CommittedCompaction> {
    const { db, path, uid, verifiedUpdateRefs, verifiedHistoryRefs, staleRefs, storagePath, candidateBytes, stateVectorB64, deleteSetUpdate, deleteSetStoragePath, foldTail, expectedVersion } = params;

    return await runTransaction(db, async (transaction) => {
        const mainRef = doc(db, path);
        const lockRef = doc(db, path, FIRESTORE_PATHS.LOCK_COMPACTION);
        const [lockSnap, mainSnap] = await Promise.all([transaction.get(lockRef), transaction.get(mainRef)]);

        // The SDK re-runs this body when the response to a commit was lost.
        // The snapshot path is unique to this attempt, so a main document
        // that names it proves that commit landed, deletes included. Taken
        // for a version race, the cycle would report a failure and leave
        // every blob it replaced in Storage.
        if (mainSnap.exists() && mainSnap.data()?.snapshotStoragePath === storagePath) {
            return {
                result: buildSnapshotResult({
                    updatesCompacted: verifiedUpdateRefs.length,
                    historySegmentsMerged: verifiedHistoryRefs.length,
                    currentVersion: expectedVersion,
                }),
                deletedRefs: [...verifiedUpdateRefs, ...verifiedHistoryRefs, ...staleRefs],
            };
        }

        // === STEP A: THE KILL SWITCH ===
        if (!lockSnap.exists() || lockSnap.data().owner !== uid) {
            throw new Error("Lock lost or expired during compaction phase - Aborting write.");
        }

        // === STEP B: Verify version ===
        let currentVersion = 0;
        if (mainSnap.exists()) {
            const data = mainSnap.data();
            if (typeof data?.version === 'number') {
                currentVersion = data.version;
            }
        }

        if (currentVersion !== expectedVersion) {
            throw new Error("Document version changed during compaction upload. Aborting to retry.");
        }

        // Deleted without re-reading: the candidate holds every one of
        // them, and only lock holders delete update/history documents (see
        // "Deletion" in the module header).
        const updatesToProcess = verifiedUpdateRefs.map(ref => ({ ref }));
        const historyToMerge = verifiedHistoryRefs.map(ref => ({ ref }));

        if (updatesToProcess.length === 0 && historyToMerge.length === 0) {
            return {
                result: { success: true, type: 'none' as const, updatesCompacted: 0, historySegmentsMerged: 0 },
                deletedRefs: [],
            };
        }

        // === STEP C: Commit Pointers ===
        const result = compactToSnapshot({
            transaction,
            mainRef,
            uid,
            storagePath,
            candidateBytes,
            stateVectorB64,
            deleteSetUpdate,
            deleteSetStoragePath,
            foldTail,
            currentVersion,
            updatesToProcess,
            historyToMerge,
        });
        // Old-epoch documents ride along in the same transaction: they are
        // never merged, only removed.
        staleRefs.forEach(ref => transaction.delete(ref));
        return {
            result,
            deletedRefs: [...updatesToProcess.map(u => u.ref), ...historyToMerge.map(h => h.ref), ...staleRefs],
        };
    });
}

/**
 * Deletes stale-epoch update/history documents when there is nothing else
 * to compact. They are deleted without re-reading (see "Deletion" in the
 * module header).
 *
 * @returns The documents the committed transaction deleted.
 */
async function deleteStaleEpochDocs(
    db: Firestore,
    path: string,
    uid: string,
    staleRefs: DocumentReference[]
): Promise<DocumentReference[]> {
    return await runTransaction(db, async (transaction) => {
        const lockRef = doc(db, path, FIRESTORE_PATHS.LOCK_COMPACTION);
        const lockSnap = await transaction.get(lockRef);
        if (!lockSnap.exists() || lockSnap.data().owner !== uid) {
            throw new Error("Lock lost or expired during compaction phase - Aborting write.");
        }
        staleRefs.forEach(ref => transaction.delete(ref));
        return staleRefs;
    });
}

/** Longest a deleted pointer's blob waits for this client's next cycle. */
const MAX_RECLAIM_DEFERRAL_MS = 2 * 60_000;

/**
 * Reclaims started by that deadline and still running, by deferral list.
 * The next cycle awaits them for the reason it awaits its own.
 */
const overdueReclaims = new WeakMap<UpdateBlobReclaim[], Promise<void>>();

/**
 * Reclaims the Storage blobs of the pointer documents a committed
 * transaction deleted (compaction here, squash in squash.ts). With its
 * pointer gone nothing reads a blob again; left alone, every oversized
 * save or push stayed in billed Storage forever.
 *
 * Must run only after the commit, and only for documents that commit
 * deleted (the transaction body's return value, so a re-run on
 * contention reports its own deletes). The deletes are blind (see
 * "Deletion" in the module header), but compaction only lists committed
 * pointers, so once the commit lands each one is gone either way, and its
 * payload is in what the commit wrote.
 *
 * The blobs are left for this client's next cycle
 * (ctx.deferredUpdateBlobs) rather than deleted now: a peer whose update
 * listener got the pointer just before the commit can still be
 * downloading one, and by the next cycle (a threshold crossing or
 * compact() call later) it has finished. Current readers survive the
 * delete either way (initial sync skips a missing blob, the update
 * listener one whose pointer is gone, and the data arrives through the
 * fold or segment), but releases that predate reclaiming quarantine an
 * update on any failed download and report a false 'corrupted-document'.
 * Without a deferral list, or once the provider is destroyed (no next
 * cycle), they are deleted now (see deleteUpdateBlobs).
 *
 * The next cycle may be hours away, or never come: until then the merged
 * payloads (over 1 MB each) stay in memory, and closing the tab orphans
 * the blobs. After MAX_RECLAIM_DEFERRAL_MS they are deleted without it.
 */
export async function reclaimUpdateBlobs(
    ctx: Pick<CompactionContext, 'storage' | 'isDestroyed' | 'deferredUpdateBlobs'>,
    blobs: UpdateBlobReclaim[]
): Promise<void> {
    const deferred = ctx.deferredUpdateBlobs;
    if (deferred && !ctx.isDestroyed()) {
        if (blobs.length === 0) return;
        deferred.push(...blobs);
        // Holds paths only: a cycle (or destroy) that takes the entries
        // first frees their payloads with them.
        const paths = new Set(blobs.map(blob => blob.path));
        const timer = setTimeout(() => {
            const due = deferred.filter(blob => paths.has(blob.path));
            if (due.length === 0) return;
            deferred.splice(0, deferred.length, ...deferred.filter(blob => !paths.has(blob.path)));
            // One that an earlier deadline started may outlast this one
            const earlier = overdueReclaims.get(deferred);
            const reclaim: Promise<void> = deleteUpdateBlobs(ctx.storage, due).then(async (unreached) => {
                // Storage was unreachable: the next cycle tries these again
                if (!ctx.isDestroyed()) deferred.push(...unreached);
                await earlier;
                if (overdueReclaims.get(deferred) === reclaim) overdueReclaims.delete(deferred);
            });
            overdueReclaims.set(deferred, reclaim);
        }, MAX_RECLAIM_DEFERRAL_MS);
        // Don't keep a Node.js process alive just for this timer
        (timer as any).unref?.();
        return;
    }
    await deleteUpdateBlobs(ctx.storage, blobs);
}

/** The Storage blob of a pointer document compact() read. */
interface UpdateBlobSource {
    blobPath: string;
    /** Whether this session wrote the pointer. */
    ownWrite: boolean;
}

/**
 * The blobs of the pointer documents among `deletedRefs` (from compact's
 * updateBlobs), with the payload of each one among `merged`.
 *
 * Except for this session's own pointers: compact() only takes documents
 * without pending writes, so their write has been acknowledged here and is
 * never re-sent. Keeping the payload (1 MB or more, until the next cycle
 * or destroy()) and re-reading the pointer would guard against nothing.
 */
function blobsOf(
    updateBlobs: Map<string, UpdateBlobSource>,
    deletedRefs: DocumentReference[],
    merged: { ref: DocumentReference; data: Uint8Array }[]
): UpdateBlobReclaim[] {
    const payloads = new Map(merged.map(u => [u.ref.path, u.data]));
    return deletedRefs.flatMap((docRef): UpdateBlobReclaim[] => {
        const blob = updateBlobs.get(docRef.path);
        if (blob === undefined) return [];
        const payload = blob.ownWrite ? undefined : payloads.get(docRef.path);
        return [payload === undefined ? { path: blob.blobPath } : { path: blob.blobPath, pointer: docRef, payload }];
    });
}

/**
 * The error a cycle fails with when it could not download a blob that
 * one of its reads named.
 *
 * Those reads can be stale even though the lock transaction reached the
 * server: the SDK answers getDoc/getDocs from its cache while it
 * considers itself offline, and from a live listener's view, which
 * trails the server. A blob is deleted only after a commit replaced or
 * deleted the pointer naming it, so a stale pointer can name a blob that
 * another client's compaction already reclaimed. Storage reports that as
 * a missing object before our commit could detect the race, and a
 * missing object is a failure retrying will not fix
 * (isPersistentCompactionFailure). A missing blob is therefore checked
 * against the pointer as the server holds it, read in a transaction
 * (getDoc could answer from the same stale view): a pointer that no
 * longer names the blob makes the failure contention, which compact()
 * retries on fresh reads. A blob missing behind a pointer that still
 * names it is gone for good. A failed check throws its own error.
 *
 * @param db - Firestore instance
 * @param error - The download error
 * @param pointerRef - The document whose read named the blob
 * @param namedBlob - The blob a version of that document names, if any
 * @param blobPath - The blob that could not be downloaded
 * @returns The error to throw
 */
async function blobDownloadError(
    db: Firestore,
    error: unknown,
    pointerRef: DocumentReference,
    namedBlob: (data: Record<string, any> | null) => string | null,
    blobPath: string
): Promise<unknown> {
    if (!isPermanentDownloadError(error)) {
        return error;
    }
    const pointer = await runTransaction(db, (transaction) => transaction.get(pointerRef));
    if (namedBlob(pointer.exists() ? pointer.data() : null) === blobPath) {
        return error;
    }
    return Object.assign(
        new Error(`${blobPath} was reclaimed by another client's compaction after this cycle read ${pointerRef.path}. Aborting to retry.`),
        { code: 'aborted' }
    );
}

/**
 * Compacts everything into the base snapshot.
 */
function compactToSnapshot(params: {
    transaction: any;
    mainRef: DocumentReference;
    uid: string;
    storagePath: string;
    candidateBytes: number;
    stateVectorB64: string;
    deleteSetUpdate: Uint8Array | null;
    deleteSetStoragePath: string | null;
    foldTail: FoldTail | null;
    currentVersion: number;
    updatesToProcess: { ref: DocumentReference }[];
    historyToMerge: { ref: DocumentReference }[];
}): CompactionResult {
    const { transaction, mainRef, uid, storagePath, candidateBytes, stateVectorB64, deleteSetUpdate, deleteSetStoragePath, foldTail, currentVersion, updatesToProcess, historyToMerge } = params;

    console.log(`Compacted to Snapshot (Size: ${candidateBytes})`);

    transaction.set(mainRef, {
        snapshotStoragePath: storagePath,
        // Drop any legacy inline snapshot now that content lives in Storage.
        // Without this, a merge:true write over an ancient inline-`content`
        // doc keeps `content` alongside snapshotStoragePath + a <=700KB
        // deleteSet, which can exceed Firestore's 1MB doc limit and abort
        // every future compaction on that doc.
        content: deleteField(),
        // Precomputed outside the transaction: the transaction body can
        // re-run on contention, and re-walking a large candidate each
        // attempt is wasted CPU.
        stateVector: stateVectorB64,
        // The vector above is what the snapshot holds contiguously from
        // clock 0; unmarked (legacy) vectors are not trusted for push
        // coverage (see snapshotStateVectorIsContiguous).
        stateVectorContiguous: true,
        // A stale fingerprint would hide newer deletions. Exactly one of
        // the two fingerprint fields survives: inline for the normal case,
        // a Cloud Storage pointer once the delete-set outgrows the inline
        // cap (dropping it entirely would send every future reconnect down
        // the spurious-push slow path).
        deleteSet: deleteSetUpdate ? Bytes.fromUint8Array(deleteSetUpdate) : deleteField(),
        deleteSetStoragePath: deleteSetStoragePath ?? deleteField(),
        // The record of the blobs above, which an older client's fold
        // leaves alone while it replaces them without deleting them (see
        // MainDocState.orphanedBlobPaths).
        snapshotBlobPaths: deleteSetStoragePath ? [storagePath, deleteSetStoragePath] : [storagePath],
        // The tail is bound to the version it was folded into: a writer
        // that predates tails bumps the version without touching these
        // fields, and readers must then ignore them. No tail clears them.
        foldTailStoragePath: foldTail?.storagePath ?? deleteField(),
        foldTailBaseClocks: foldTail?.baseClocks ?? deleteField(),
        foldTailVersion: foldTail ? nextSnapshotVersion(currentVersion) : deleteField(),
        version: nextSnapshotVersion(currentVersion),
        updatedAt: serverTimestamp(),
        // Identifies the compacting client. Its own snapshot listener still
        // runs the coverage check: the fold may hold data it lacks.
        origin: uid,
    }, { merge: true });

    updatesToProcess.forEach(u => transaction.delete(u.ref));
    historyToMerge.forEach(h => transaction.delete(h.ref));

    return buildSnapshotResult({
        updatesCompacted: updatesToProcess.length,
        historySegmentsMerged: historyToMerge.length,
        currentVersion,
    });
}

/**
 * Handles compaction errors with exponential backoff retry.
 */
async function handleCompactionError(
    ctx: CompactionContext,
    error: any,
    attempt: number
): Promise<CompactionResult> {
    const { isDestroyed } = ctx;

    if (shouldRetryCompaction({ error, attempt, isDestroyed: isDestroyed() })) {
        const backoff = calculateBackoff(attempt);
        console.warn(`Compaction failed (attempt ${attempt}). Retrying in ${Math.floor(backoff)}ms...`, error);

        await wait(backoff);

        if (!isDestroyed()) {
            return compact(ctx, attempt + 1);
        }
    }

    console.error("Compaction failed permanently.", error);
    return {
        success: false,
        type: 'none',
        updatesCompacted: 0,
        historySegmentsMerged: 0,
        error: error instanceof Error ? error : new Error(String(error)),
    };
}
