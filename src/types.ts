/**
 * Type Definitions and Constants
 *
 * This module contains shared type definitions, interfaces, and constants
 * used throughout the y-fire library. Includes:
 * - Configuration interfaces (FireProviderConfig)
 * - Internal interfaces (UpdateMetadata, TestHooks)
 * - Firestore path constants
 * - Default configuration values
 *
 * @module types
 */

import { FirebaseApp } from "@firebase/app";
import * as Y from "yjs";

/**
 * Metadata extracted from a Yjs update blob.
 * Represents the clock range for a single client's operations within an update.
 */
export interface UpdateMetadata {
    /** The Yjs client ID that generated these operations */
    clientID: number;
    /** The starting clock value (inclusive) */
    clockStart: number;
    /** The ending clock value (exclusive) */
    clockEnd: number;
}

/**
 * Test hooks for dependency injection during testing.
 * @internal
 */
export interface TestHooks {
    /** Called before compaction transaction begins */
    beforeTransaction?: () => Promise<void>;
}

/**
 * Configuration options for FireProvider.
 */
export interface FireProviderConfig {
    /** Firebase app instance */
    firebaseApp: FirebaseApp;
    /** The Yjs document to sync */
    ydoc: Y.Doc;
    /** Firestore document path for this document */
    path: string;
    /** 
     * Number of updates that triggers compaction consideration.
     * @default 50 
     */
    maxUpdatesThreshold?: number;
    /**
     * Debounce wait time in milliseconds before saving updates. 0 saves
     * without debouncing; negative values are rejected.
     * @default 500
     */
    maxWaitTime?: number;
    /**
     * Upper bound in milliseconds on how long buffered local updates may be
     * deferred. The debounce timer resets on every local edit, so without
     * this cap a user typing continuously would never trigger a save: the
     * buffer grows unboundedly and nothing is persisted until they pause.
     * Once the oldest buffered update is older than this, a save is forced
     * even while edits keep arriving.
     * @default maxWaitTime * 10
     */
    maxAggregationTime?: number;
    /**
     * Whether compaction garbage-collects the content of deleted items when
     * building the snapshot. Without GC, snapshots produced by
     * Y.mergeUpdates grow with the document's total historical churn rather
     * than its live content, so long-lived documents pay ever-growing
     * download/merge/upload costs. GC preserves state vectors and
     * delete-sets (only tombstone *content* is dropped) and matches the
     * default behavior of live Y.Doc instances.
     * @default true
     */
    gcCompaction?: boolean;
    /** 
     * Current subdocument depth. Used internally for recursion limiting.
     * @default 0 
     */
    depth?: number;
    /** 
     * Time-to-live for distributed locks in milliseconds.
     * @default 60000 (60 seconds) 
     */
    lockTTL?: number;
    /** 
     * Maximum number of updates to process in a single compaction run.
     * Prevents unbounded memory usage.
     * @default 500 
     */
    compactionLimit?: number;
    /**
     * Number of history segments allowed to accumulate before compaction
     * folds everything (snapshot + history + updates) into a new base
     * snapshot. Between folds, compaction runs in cheap DELTA mode: it
     * merges only the pending update documents into one history segment —
     * O(new data) CPU and bandwidth instead of downloading, re-merging and
     * re-uploading the whole snapshot every maxUpdatesThreshold updates.
     * On aged documents (multi-MB snapshots) this cuts steady-state
     * compaction transfer by roughly this factor.
     * Set to 1 to restore the old always-fold behavior. Values above 100
     * behave like 100: one fold merges at most 99 history segments
     * (Firestore's 500-write transaction limit).
     * @default 8
     */
    historyFoldThreshold?: number;
    /**
     * How subdocument providers are started.
     *
     * - `'eager'` (default): every subdocument that appears in the document
     *   gets a FireProvider immediately. Simple, but a document with N
     *   subdocuments pays N initial syncs and 3N Firestore listeners at
     *   startup even if the UI renders none of them.
     * - `'lazy'`: follows the Yjs lazy-loading convention — subdocuments
     *   arriving from remote peers are only synced once `subdoc.load()` is
     *   called (or when created with `autoLoad: true`). Locally created
     *   subdocuments (whose `shouldLoad` is true by default) still sync
     *   immediately.
     *
     * @default 'eager'
     */
    subdocLoadingMode?: 'eager' | 'lazy';
    /**
     * Pre-measured clock offset (serverTime - clientTime, ms) to reuse for
     * distributed locking. Passed by parent providers to their subdocument
     * providers: clock skew is a property of the client, not the document,
     * so re-measuring it per subdoc costs 3 Firestore ops each for no
     * benefit — with hundreds of object subdocs that is a startup storm.
     * @internal
     */
    cachedClockOffset?: number;
    /**
     * Settles once local persistence has loaded the stored state into
     * `ydoc` (y-indexeddb / y-idb: `persistence.whenSynced`). Pass it when
     * the provider is constructed before that load completes: initial sync
     * still reads the server meanwhile, but waits for it before comparing
     * the local doc with the server. A doc that is still empty there
     * downloads the whole Storage snapshot local persistence is about to
     * load anyway, and old-epoch local state slips past the epoch fence.
     * A rejection, or no settlement within 10 seconds, lets sync proceed
     * without it. Not passed on to subdocument providers.
     */
    localReady?: Promise<unknown>;
    /**
     * Test hooks for dependency injection.
     * @internal
     */
    testHooks?: TestHooks;
    /**
     * Whether to enable Firestore offline persistence.
     */
    persistence?: {
        enabled: boolean;
    };
}

/**
 * Origins used to tag updates from Firebase.
 * Used to prevent echo/loops when applying remote updates.
 */
export const FIREBASE_ORIGINS = {
    SNAPSHOT: 'origin:firebase/snapshot',
    HISTORY: 'origin:firebase/history',
    UPDATE: 'origin:firebase/update',
} as const;

/**
 * Firestore path constants.
 */
export const FIRESTORE_PATHS = {
    UPDATES: 'updates',
    HISTORY: 'history',
    MAINTENANCE: 'maintenance',
    LOCK_COMPACTION: 'metadata/lock_compaction',
} as const;

/**
 * Default configuration values.
 */
export const DEFAULTS = {
    MAX_UPDATES_THRESHOLD: 50,
    MAX_WAIT_TIME: 500,
    /** History segments accumulated before compaction folds into the snapshot */
    HISTORY_FOLD_THRESHOLD: 8,
    /** maxAggregationTime = maxWaitTime * this, unless configured explicitly */
    MAX_AGGREGATION_MULTIPLIER: 10,
    DEPTH: 0,
    LOCK_TTL: 60000,
    COMPACTION_LIMIT: 200, // P0: Reduced from 500 to stay under Firestore 500 op limit
    MAX_SUBDOC_DEPTH: 50,
    MAX_RETRIES: 5,
    /**
     * Real-time listeners that stay up this long count as healthy: their
     * next error restarts the re-sync backoff instead of counting toward
     * MAX_RETRIES.
     */
    LISTENER_HEALTHY_MS: 30_000,
    /**
     * Longest wait between initial-sync attempts while the client is
     * offline (these attempts do not count toward MAX_RETRIES).
     */
    OFFLINE_SYNC_RETRY_MAX_MS: 10_000,
    /** Maximum docs to fetch per batch during initial sync (P0.1 fix) */
    SYNC_BATCH_SIZE: 100,
    /** Pending-update count that forces a compaction trigger, bypassing the trigger cooldown */
    REALTIME_LIMIT: 200,
    /** Minimum time between compaction triggers from a single client's listener */
    COMPACTION_TRIGGER_COOLDOWN_MS: 10_000,
    /**
     * Shortest pause of the automatic trigger after a cycle that compacted
     * nothing, usually because another client holds the lock (up to twice
     * this with jitter). Applies even at REALTIME_LIMIT.
     */
    COMPACTION_CONTENDED_PAUSE_MS: 3_000,
    /**
     * Cap on the automatic-compaction backoff after failures that retrying
     * cannot fix. The first delay is COMPACTION_TRIGGER_COOLDOWN_MS and it
     * doubles per consecutive failure up to this cap (plus jitter).
     */
    COMPACTION_FAILURE_BACKOFF_MAX_MS: 30 * 60_000,
    /** Firestore maximum document size in bytes (1MB) */
    FIRESTORE_DOC_LIMIT: 1_048_576,
    /**
     * Updates larger than this are offloaded to Cloud Storage instead of
     * being inlined in a Firestore document. Leaves headroom below
     * FIRESTORE_DOC_LIMIT for field names, metadata arrays, and overhead.
     */
    INLINE_UPDATE_LIMIT: 1_040_384, // FIRESTORE_DOC_LIMIT - 8KB
    /** Maximum consecutive save failures before emitting save-rejected */
    MAX_SAVE_RETRIES: 5,
    /**
     * How long destroy() waits for Firestore to acknowledge its final
     * writes. Offline the ack never comes; the writes stay queued in the
     * SDK and are sent on reconnect, so destroy() settles anyway.
     */
    DESTROY_FLUSH_TIMEOUT_MS: 5_000,
    /**
     * How long initial sync waits for `localReady`. y-idb's whenSynced
     * never rejects, and never settles if the persistence is destroyed
     * first; past this, sync proceeds as if the option were absent.
     */
    LOCAL_READY_TIMEOUT_MS: 10_000,
    /**
     * How long compaction and squash wait for the clock-skew probe before
     * their first lock. Its write resolves only when the server
     * acknowledges it, which never happens while offline; past this, the
     * operation gives up as a lock transaction would offline.
     */
    CLOCK_SKEW_PROBE_TIMEOUT_MS: 10_000,
    /**
     * Caps on documents deleted per compaction transaction. Firestore
     * transactions allow at most 500 writes; updates + history + 1 snapshot
     * set must stay within that budget (400 + 99 + 1 = 500).
     */
    MAX_COMPACTION_UPDATES: 400,
    MAX_COMPACTION_HISTORY: 99,
    /**
     * Maximum size of the delete-set fingerprint stored inline on the main
     * document. Larger fingerprints are offloaded to Cloud Storage
     * (`deleteSetStoragePath`). So are smaller ones that would not fit
     * within INLINE_UPDATE_LIMIT beside the main document's base64 state
     * vector, which grows with every client ever seen.
     */
    MAX_DELETE_SET_FIELD_BYTES: 700_000,
} as const;
