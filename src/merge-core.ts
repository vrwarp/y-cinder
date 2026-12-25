/**
 * Merge Core Module
 *
 * Shared merge logic used by both the main thread (merge-utils fallback
 * paths) and the Web Worker (merge-worker). This module is bundled into the
 * worker blob by scripts/bundle-worker.js, so it must stay dependency-free
 * apart from yjs.
 *
 * ## Why garbage collection matters here
 *
 * `Y.mergeUpdates` is fast but never garbage-collects: the content of every
 * deleted item is carried forward verbatim. For a document that has been
 * edited for a long time (high churn), the compacted snapshot therefore
 * grows linearly with *total historical churn*, not with live content —
 * every compaction, download, and initial sync pays for text deleted months
 * ago.
 *
 * Rewriting the merged update through a temporary Y.Doc with GC enabled
 * replaces deleted item content with tiny GC id-ranges. This matches what
 * every live client already does locally (Y.Doc defaults to gc: true), so
 * it does not change convergence semantics — state vectors and delete-sets
 * are fully preserved.
 *
 * @module merge-core
 */

import * as Y from 'yjs';

/**
 * Options controlling merge behavior.
 */
export interface MergeOptions {
    /**
     * When true, the merged result is rewritten through a temporary Y.Doc
     * with garbage collection enabled, dropping deleted-item content.
     */
    gc?: boolean;
    /**
     * When true, the updates make up a whole document (a fold's snapshot),
     * and mergeUpdatesWithMeta reports as its state vector what the result
     * holds contiguously from clock 0 instead of its clock ends.
     */
    snapshot?: boolean;
}

/**
 * Merges Yjs updates, optionally garbage-collecting the result.
 *
 * @param updates - Array of update blobs to merge
 * @param options - Merge options (gc)
 * @returns The merged (and possibly GC-rewritten) update
 */
export function mergeUpdatesCore(updates: Uint8Array[], options?: MergeOptions): Uint8Array {
    if (options?.gc) {
        const collected = rebuildWithGc(updates, (_doc, result) => result);
        if (collected !== null) {
            return collected;
        }
    }
    return Y.mergeUpdates(updates);
}

/**
 * Result of a merge that also validates the output and derives the
 * snapshot metadata compaction needs.
 */
export interface MergeWithMetaResult {
    /** The merged (and possibly GC-rewritten) update */
    result: Uint8Array;
    /** Encoded state vector of the result */
    stateVector: Uint8Array;
    /**
     * Structs-empty update carrying the result's full delete-set (the
     * snapshot's inline "fingerprint" used by reconnect fast paths).
     */
    dsUpdate: Uint8Array;
}

/**
 * Merges updates and derives the metadata compaction stores alongside the
 * snapshot: the state vector and the delete-set fingerprint. Throwing here
 * means the merged candidate failed structural validation and must not be
 * committed.
 *
 * Why one combined operation: at multi-megabyte snapshot sizes the lazy
 * walks alone (`encodeStateVectorFromUpdate` + `diffUpdate`) cost hundreds
 * of milliseconds — profiled at ~670 ms for a 10 MB / 300k-struct
 * snapshot. Run inside the merge Web Worker they cost the main thread
 * nothing, and on the GC path they are nearly free because the rebuilt
 * Y.Doc is already in hand (the state vector is O(clients) and the
 * delete-set encodes straight from the store instead of re-walking the
 * binary).
 */
export function mergeUpdatesWithMeta(updates: Uint8Array[], options?: MergeOptions): MergeWithMetaResult {
    if (options?.gc) {
        // Applying cleanly IS structural validation; derive everything
        // from the live doc.
        const collected = rebuildWithGc(updates, (doc, result) => {
            const stateVector = Y.encodeStateVector(doc);
            // Diff against the doc's own state: no structs, full DS
            const dsUpdate = Y.encodeStateAsUpdate(doc, stateVector);
            return { result, stateVector, dsUpdate };
        });
        if (collected !== null) {
            return collected;
        }
        // Missing dependencies: fall through to lazy walks on the
        // gap-preserving plain merge.
    }

    const merged = Y.mergeUpdates(updates);

    // Plain merge (or GC fallback): validate + derive via lazy walks.
    // parseUpdateMeta walks every struct and diffUpdate additionally
    // parses the delete-set, so together they reject the same corruption
    // Y.decodeUpdate would.
    //
    // parseUpdateMeta (not encodeStateVectorFromUpdate) is load-bearing:
    // the latter returns an EMPTY vector for updates whose structs do not
    // start at clock 0 — true of every PARTIAL merge (delta-compaction
    // segments, gap-preserving fallbacks). An empty state vector both
    // breaks the sync layer's redundancy checks (empty = "covers nothing"
    // = segment skipped as vacuously redundant) and makes the dsUpdate
    // diff below degenerate to the whole update.
    const clockEnds = Y.encodeStateVector(Y.parseUpdateMeta(merged).to);
    // A snapshot is the opposite case: the push guard reads its state
    // vector as the range [0, sv) the server holds (buildServerCoverage).
    // When the merge skips clocks of a client (an update document written
    // without the same client's earlier structs, which is also what sends
    // a GC rebuild here), its clock ends claim the gap, and the client
    // holding the missing range would never push it.
    // encodeStateVectorFromUpdate stops at the gap.
    const stateVector = options?.snapshot ? Y.encodeStateVectorFromUpdate(merged) : clockEnds;
    // Diffed against the clock ends: no structs, full delete-set
    const dsUpdate = Y.diffUpdate(merged, clockEnds);
    return { result: merged, stateVector, dsUpdate };
}

/**
 * Merges updates by loading them into a temporary Y.Doc with garbage
 * collection enabled and re-encoding it.
 *
 * The first update (a fold's base snapshot) is applied as it is and only
 * the others are merged first: a plain merge of all of them would decode
 * and re-encode the whole document just to decode it again here. Merging
 * the others keeps an update that arrives ahead of its dependencies from
 * being queued and re-merged once per update. All of it is one
 * transaction, so content is collected and structs are merged once, as if
 * a single merged update had been applied.
 *
 * Safety rules:
 * - If the updates have missing dependencies (Yjs queues them as
 *   pendingStructs/pendingDs), rebuilding would silently drop the queued
 *   data, so null is returned.
 * - If applying fails for any reason, null is returned and the caller's
 *   plain merge decides what to do with the input.
 * - The rebuilt update is only preferred when it is not larger than their
 *   plain merge (re-encoding a document splits every run that was typed
 *   into). The parts add up to that size but for a few header bytes, or
 *   to more when they overlap, so the merge itself only runs when the
 *   rebuilt update exceeds them.
 *
 * @param updates - Array of update blobs to merge
 * @param derive - Computes the return value from the rebuilt doc (destroyed
 *                 afterwards) and the merged update
 * @returns What derive returned, or null when rewriting is unsafe
 */
function rebuildWithGc<T>(updates: Uint8Array[], derive: (doc: Y.Doc, result: Uint8Array) => T): T | null {
    const doc = new Y.Doc({ gc: true });
    try {
        const parts = updates.length > 2 ? [updates[0], Y.mergeUpdates(updates.slice(1))] : updates;
        doc.transact(() => parts.forEach(update => Y.applyUpdate(doc, update)));

        // Missing dependencies stay queued on the store and would be
        // silently dropped by encodeStateAsUpdate — fall back to the
        // gap-preserving plain merge.
        const store = doc.store as unknown as { pendingStructs: unknown; pendingDs: unknown };
        if (store.pendingStructs !== null || store.pendingDs !== null) {
            return null;
        }

        let result = Y.encodeStateAsUpdate(doc);
        if (result.byteLength > parts.reduce((sum, part) => sum + part.byteLength, 0)) {
            const merged = Y.mergeUpdates(updates);
            if (merged.byteLength < result.byteLength) {
                result = merged;
            }
        }
        return derive(doc, result);
    } catch (e) {
        console.warn('GC rewrite of merged update failed; using plain merge result', e);
        return null;
    } finally {
        doc.destroy();
    }
}

/**
 * Rewrites a merged update through a temporary Y.Doc with garbage
 * collection enabled.
 *
 * Safety rules:
 * - If the update has missing dependencies (Yjs queues them as
 *   pendingStructs/pendingDs), rebuilding would silently drop the queued
 *   data, so the input is returned unchanged.
 * - If applying fails for any reason, the input is returned unchanged and
 *   downstream validation decides what to do with it.
 * - The rebuilt update is only preferred when it is not larger than the
 *   input (re-encoding a churn-free document can add slight overhead).
 *
 * @param merged - A merged update (output of Y.mergeUpdates)
 * @returns GC-rewritten update, or the input when rewriting is unsafe
 */
export function gcMergedUpdate(merged: Uint8Array): Uint8Array {
    return rebuildWithGc([merged], (_doc, result) => result) ?? merged;
}
