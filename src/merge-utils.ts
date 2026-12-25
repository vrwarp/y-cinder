/**
 * Merge Utilities Module
 * 
 * Provides async merge operations that can run either on the main thread
 * or in a Web Worker (when available) to prevent UI blocking.
 * 
 * ## Architecture
 * 
 * 1. On first call, attempts to create a Web Worker from a pre-bundled blob
 * 2. If Worker is available, merges happen off main thread
 * 3. If Worker fails (e.g., Node.js, strict CSP), falls back to sync merge
 * 
 * ## Bundling
 * 
 * The worker code (including Yjs) is pre-bundled at build time by
 * `scripts/bundle-worker.js` into `generated/merge-worker-blob.ts`.
 * No external CDN or network requests are needed at runtime.
 * 
 * ## Fallback Strategy
 * 
 * The async merge always works - it just uses sync merge on the main thread
 * when workers aren't available. This ensures compatibility across environments.
 *
 * The same worker gzips Cloud Storage uploads (`gzipBlobAsync`), so the
 * compression of a multi-MB fold snapshot stays off the main thread too.
 * 
 * @module merge-utils
 */

import * as Y from 'yjs';
import { mergeUpdatesCore, mergeUpdatesWithMeta, MergeOptions, MergeWithMetaResult } from './merge-core';
import { gzipBlob, isGzipAvailable } from './gzip';
import { MERGE_WORKER_CODE } from './generated/merge-worker-blob';

export type { MergeOptions, MergeWithMetaResult } from './merge-core';

/** Response payload from the worker (plain or meta request) */
interface WorkerResponse {
    result: Uint8Array;
    stateVector?: Uint8Array;
    dsUpdate?: Uint8Array;
}

// Worker instance (lazily initialized, singleton)
let mergeWorker: Worker | null = null;
// Object URL the worker was created from; revoked once the worker has
// loaded its script, or is gone
let workerUrl: string | null = null;
let workerInitialized = false;
// Whether the current worker has loaded its script and started
let workerReady = false;
let workerSupported = true; // Assume supported until proven otherwise
// Shuts the worker down after WORKER_IDLE_MS without a request
let idleTimer: ReturnType<typeof setTimeout> | null = null;

// Pending merge requests
const pendingRequests = new Map<string, {
    resolve: (response: WorkerResponse) => void;
    reject: (error: Error) => void;
    /** Answers the request with its main-thread fallback */
    runLocally: () => void;
    /** Fallback timer — cleared as soon as the worker responds */
    timer: ReturnType<typeof setTimeout>;
}>();

// Request ID counter
let requestIdCounter = 0;

/** How long a merge waits for the worker before running on the main thread */
const MERGE_TIMEOUT_MS = 30_000;

/**
 * How long a diff waits for the worker before running on the main thread.
 * Far shorter than the merge budget: a sync is waiting on the result, and
 * the diff of even a multi-MB snapshot takes the worker well under a
 * second (~130 ms at 3.3 MB on desktop).
 */
const DIFF_TIMEOUT_MS = 5_000;

/**
 * How long the worker may sit without a request before it is shut down.
 * A page compacts every few minutes at most, and an idle worker keeps its
 * thread, its own copy of Yjs and the heap its largest merge grew to. The
 * next request starts a fresh one. Long enough that the requests of one
 * compaction (merge, gzip, tail merge, with uploads in between) share one.
 */
const WORKER_IDLE_MS = 60_000;

/**
 * Generate a unique request ID.
 */
function generateRequestId(): string {
    return `merge-${requestIdCounter++}-${Date.now()}`;
}

/** Releases the object URL the worker script was loaded from. */
function revokeWorkerUrl(): void {
    if (workerUrl === null) {
        return;
    }
    const url = workerUrl;
    workerUrl = null;
    try {
        URL.revokeObjectURL(url);
    } catch {
        // Nothing to release if the environment cannot revoke it
    }
}

/** Stops the worker and releases what it holds; initWorker starts a new one. */
function stopWorker(): void {
    if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
    if (mergeWorker) {
        // An event it already queued must not be taken for its successor's
        mergeWorker.onmessage = null;
        mergeWorker.onerror = null;
        mergeWorker.terminate();
        mergeWorker = null;
    }
    revokeWorkerUrl();
    workerInitialized = false;
    workerReady = false;
}

/** Restarts the idle countdown; it only runs while no request is pending. */
function scheduleIdleStop(): void {
    if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
    if (mergeWorker === null || pendingRequests.size > 0) {
        return;
    }
    idleTimer = setTimeout(stopWorker, WORKER_IDLE_MS);
    // Don't keep Node.js processes alive just for this timer
    (idleTimer as any).unref?.();
}

/**
 * Initialize the merge worker (lazy, singleton pattern).
 * Returns true if worker is available, false otherwise.
 */
function initWorker(): boolean {
    if (workerInitialized) {
        return workerSupported;
    }

    workerInitialized = true;

    // Check if we're in a browser environment with Worker support
    if (typeof Worker === 'undefined') {
        workerSupported = false;
        console.debug('Web Workers not available - using main thread merge');
        return false;
    }

    try {
        // Create worker from pre-bundled code (no external network requests)
        const blob = new Blob([MERGE_WORKER_CODE], { type: 'application/javascript' });
        workerUrl = URL.createObjectURL(blob);
        mergeWorker = new Worker(workerUrl);

        // Handle worker messages
        mergeWorker.onmessage = (event) => {
            const { id, result, stateVector, dsUpdate, error, type } = event.data;

            if (type === 'ready') {
                // The script is loaded: release the blob holding a second
                // copy of it instead of keeping it for the worker's life
                workerReady = true;
                revokeWorkerUrl();
                console.debug('Merge worker ready');
                return;
            }

            const pending = pendingRequests.get(id);
            if (!pending) {
                console.warn('Received response for unknown request:', id);
                return;
            }

            pendingRequests.delete(id);
            clearTimeout(pending.timer);
            scheduleIdleStop();

            if (error) {
                pending.reject(new Error(error));
            } else if (result) {
                pending.resolve({ result, stateVector, dsUpdate });
            } else {
                // Already removed from pendingRequests with its timer cleared,
                // so without this the caller would wait forever.
                pending.reject(new Error('Worker responded without a result'));
            }
        };

        // Handle worker errors
        mergeWorker.onerror = (event) => {
            console.error('Worker error:', event);
            const requests = [...pendingRequests.values()];
            pendingRequests.clear();
            const crashed = workerReady;

            // Disable worker and fall back to main thread
            stopWorker();
            workerInitialized = true;
            workerSupported = false;

            requests.forEach((pending) => {
                clearTimeout(pending.timer);
                if (crashed) {
                    // One of these may be what killed it: don't repeat it here
                    pending.reject(new Error('Worker crashed'));
                } else {
                    // The script never ran (a CSP without blob: in worker-src
                    // reports that here, not from the constructor), so the
                    // requests are treated like any without a worker
                    pending.runLocally();
                }
            });
        };

        scheduleIdleStop();
        return true;
    } catch (err) {
        console.debug('Failed to create merge worker, using main thread:', err);
        workerSupported = false;
        mergeWorker = null;
        revokeWorkerUrl();
        return false;
    }
}

/**
 * Merge Yjs updates asynchronously, using Web Worker when available.
 * 
 * This function:
 * 1. Attempts to use a Web Worker if available (non-blocking)
 * 2. Falls back to main thread sync merge if Worker fails
 * 
 * @param updates - Array of Uint8Array updates to merge
 * @param options - Merge options; `gc: true` garbage-collects deleted
 *                  content from the result (used for snapshot compaction)
 * @returns Promise resolving to merged Uint8Array
 *
 * @example
 * ```typescript
 * const merged = await mergeUpdatesAsync([update1, update2, update3]);
 * const snapshot = await mergeUpdatesAsync(blobs, { gc: true });
 * ```
 */
export async function mergeUpdatesAsync(updates: Uint8Array[], options?: MergeOptions): Promise<Uint8Array> {
    // Edge case: empty array
    if (updates.length === 0) {
        return new Uint8Array(0);
    }
    // NOTE: We intentionally do NOT short-circuit for length === 1, so the
    // single-update case still takes the same code path as any other.
    //
    // Be aware of what that does and does not buy: Y.mergeUpdates itself
    // short-circuits on a one-element array and returns the blob unparsed,
    // so a corrupt single update is NOT rejected here (two or more updates
    // are parsed, and a corrupt one throws). Callers that must not commit an
    // invalid blob use mergeUpdatesWithMetaAsync, which derives the state
    // vector from the result and therefore does parse it — that is the path
    // compaction takes before writing a snapshot.

    // Try to use worker
    if (initWorker() && mergeWorker) {
        const response = await postToWorker(
            { updates, gc: !!options?.gc, meta: false },
            () => ({ result: mergeUpdatesCore(updates, options) })
        );
        return response.result;
    }

    // Fallback: sync merge on main thread
    // Wrap in Promise.resolve to keep API consistent
    return Promise.resolve(mergeUpdatesCore(updates, options));
}

/**
 * Merge updates AND derive compaction metadata (state vector + delete-set
 * fingerprint), validating the result — all inside the Web Worker when
 * available.
 *
 * At multi-megabyte snapshot sizes the metadata walks alone cost hundreds
 * of main-thread milliseconds (~670 ms at 10 MB / 300k structs), so
 * compaction uses this instead of merging in the worker and then walking
 * the result on the main thread. Rejects if the merged candidate fails
 * structural validation.
 *
 * @param updates - Array of Uint8Array updates to merge
 * @param options - Merge options (gc, snapshot)
 * @returns Promise resolving to the merged update plus its metadata
 */
export async function mergeUpdatesWithMetaAsync(
    updates: Uint8Array[],
    options?: MergeOptions
): Promise<MergeWithMetaResult> {
    if (initWorker() && mergeWorker) {
        const response = await postToWorker(
            { updates, gc: !!options?.gc, snapshot: !!options?.snapshot, meta: true },
            () => mergeUpdatesWithMeta(updates, options)
        );
        if (response.stateVector && response.dsUpdate) {
            return { result: response.result, stateVector: response.stateVector, dsUpdate: response.dsUpdate };
        }
        // Worker dropped the meta fields — derive on the main thread from
        // its merge result (defensive; should not happen since worker and
        // client are bundled together). gc already happened in the worker.
        return mergeUpdatesWithMeta([response.result], { gc: false, snapshot: options?.snapshot });
    }

    return Promise.resolve(mergeUpdatesWithMeta(updates, options));
}

/**
 * Computes `Y.diffUpdate(update, stateVector)` — the part of the update a
 * document at that state vector lacks — in the Web Worker when available.
 *
 * Used for a local document that is BEHIND a large snapshot: applying the
 * whole snapshot makes Yjs decode every struct and resolve its origins
 * against the store, including the 90%+ the document already holds
 * (~300 ms of main thread at 3.3 MB), whereas applying the diff only
 * integrates what is missing. Rejects if the update is corrupt.
 *
 * @param update - V1-encoded update (a snapshot blob)
 * @param stateVector - Encoded state vector of the receiving document
 * @returns Promise resolving to the V1-encoded diff
 */
export async function diffUpdateAsync(update: Uint8Array, stateVector: Uint8Array): Promise<Uint8Array> {
    if (initWorker() && mergeWorker) {
        const response = await postToWorker(
            { updates: [update], gc: false, meta: false, diffAgainst: stateVector },
            () => ({ result: Y.diffUpdate(update, stateVector) }),
            DIFF_TIMEOUT_MS
        );
        return response.result;
    }

    return Promise.resolve(Y.diffUpdate(update, stateVector));
}

/**
 * gzip-compresses a blob for a Cloud Storage upload (see gzipBlob),
 * inside the Web Worker when available. Compression Streams run on the
 * calling thread: ~200 ms for a 3.3 MB snapshot, round-trip check
 * included.
 *
 * @param blob - The raw blob
 * @returns Promise resolving to the verified gzip stream
 * @throws When the blob must be uploaded raw instead
 */
export async function gzipBlobAsync(blob: Uint8Array): Promise<Uint8Array> {
    // Without the API the worker could only refuse: don't start it or copy
    // the blob to it for that (gzipBlob below rejects right away)
    if (isGzipAvailable() && initWorker() && mergeWorker) {
        const response = await postToWorker(
            { updates: [blob], gc: false, meta: false, gzip: true },
            async () => ({ result: await gzipBlob(blob) })
        );
        return response.result;
    }

    return gzipBlob(blob);
}

/**
 * Posts a request to the merge worker with a main-thread fallback.
 *
 * @param message - Request fields (id is added here)
 * @param fallback - Main-thread computation used if the worker does not
 *                   respond in time or never started
 * @param timeoutMs - How long to wait for the worker (default 30 s)
 */
function postToWorker(
    message: { updates: Uint8Array[]; gc: boolean; snapshot?: boolean; meta: boolean; diffAgainst?: Uint8Array; gzip?: boolean },
    fallback: () => WorkerResponse | Promise<WorkerResponse>,
    timeoutMs: number = MERGE_TIMEOUT_MS
): Promise<WorkerResponse> {
    return new Promise((resolve, reject) => {
        const id = generateRequestId();
        const runLocally = () => {
            try {
                resolve(fallback());
            } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        };

        // Fallback timeout to prevent hanging; cleared when the worker responds
        const timer = setTimeout(() => {
            if (pendingRequests.has(id)) {
                pendingRequests.delete(id);
                // The worker is hung or still computing this request, which
                // is about to run here as well. With nothing else pending,
                // stop it: a later request would only queue behind it.
                if (pendingRequests.size === 0) {
                    stopWorker();
                }
                console.warn('Worker merge timed out, falling back to main thread');
                runLocally();
            }
        }, timeoutMs);
        // Don't keep Node.js processes alive just for this fallback timer
        (timer as any).unref?.();

        pendingRequests.set(id, { resolve, reject, runLocally, timer });
        scheduleIdleStop();

        try {
            // Send updates to worker
            // Note: We don't transfer buffers here as we may need them for fallback
            mergeWorker!.postMessage({ id, ...message });
        } catch (err) {
            pendingRequests.delete(id);
            clearTimeout(timer);
            scheduleIdleStop();
            reject(err instanceof Error ? err : new Error(String(err)));
        }
    });
}

/**
 * Check if Web Worker merge is available.
 * 
 * @returns true if merges will happen off main thread
 */
export function isWorkerMergeAvailable(): boolean {
    initWorker();
    return workerSupported && mergeWorker !== null;
}

/**
 * Terminate the merge worker (cleanup).
 * Call this when you're done with merging.
 */
export function terminateMergeWorker(): void {
    stopWorker();
    pendingRequests.forEach((pending) => {
        clearTimeout(pending.timer);
        pending.reject(new Error('Merge worker terminated'));
    });
    pendingRequests.clear();
    workerSupported = true; // Reset for potential restart
}
