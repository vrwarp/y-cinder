/**
 * Distributed Locking Module
 *
 * Provides distributed locking primitives for coordinating exclusive operations
 * (like compaction) across multiple clients. Uses Firestore transactions and
 * server timestamps to ensure correctness despite client clock skew.
 *
 * ## Lock Semantics
 *
 * - **TTL-based expiry**: Locks automatically expire after lockTTL milliseconds
 * - **Re-entrant**: A client can re-acquire its own unexpired lock
 * - **Clock-skew tolerant**: Uses server timestamps for all time comparisons
 *
 * ## Implementation
 *
 * The lock is stored as a Firestore document with:
 * - `owner`: Client ID that holds the lock
 * - `createdAt`: Server timestamp when lock was acquired
 *
 * Before acquiring, we measure clock skew by round-tripping through the server,
 * ensuring accurate TTL calculations even when client clocks are wrong.
 *
 * @module locking
 */

import {
    Firestore,
    doc,
    collection,
    getDoc,
    setDoc,
    deleteDoc,
    runTransaction,
    serverTimestamp,
} from "@firebase/firestore";
import { FIRESTORE_PATHS } from "./types";
import {
    estimateServerNow,
    isLockBusy,
    isLockExpired,
    offsetFromProbe,
    readLockCreatedAt,
    readProbeServerTime,
} from './locking-policy';

/**
 * Measures the difference between client clock and server clock.
 * 
 * This is critical for distributed locking to work correctly when clients
 * have clock skew. The returned offset can be used to estimate server time:
 * `serverTime ≈ Date.now() + offset`
 * 
 * Implementation:
 * 1. Write a document with serverTimestamp()
 * 2. Read it back to get the server's timestamp
 * 3. Calculate the difference from local time
 * 4. Clean up the temporary document
 * 
 * @param db - Firestore instance
 * @param path - Base document path
 * @param uid - Unique client ID (used for temp doc naming)
 * @returns The offset in milliseconds (ServerTime - ClientTime).
 *          Positive means server is ahead of client.
 *          Returns 0 if measurement fails.
 * 
 * @example
 * ```typescript
 * const offset = await measureClockSkew(db, 'docs/abc', 'client123');
 * const serverNow = Date.now() + offset;
 * ```
 */
export async function measureClockSkew(
    db: Firestore,
    path: string,
    uid: string
): Promise<number> {
    try {
        return await probeClockSkew(db, path, uid);
    } catch (e) {
        // If we can't write/read, assume 0 skew (best effort)
        console.warn("Failed to measure clock skew:", e);
        return 0;
    }
}

/** How long a probe write may stay unacknowledged before its delete is queued */
const PROBE_ACK_TIMEOUT_MS = 30_000;

/**
 * One clock-skew probe (see measureClockSkew); rejects when it fails.
 *
 * With a persistent cache, a write made offline is sent in a later session if
 * the app closes first, and nothing chained on its ack ever runs. So the
 * delete of an overdue probe is queued behind it, and the skew is measured
 * with a second probe once the first is acknowledged.
 */
async function probeClockSkew(
    db: Firestore,
    path: string,
    uid: string,
    isSecondProbe = false
): Promise<number> {
    const maintCollection = collection(db, path, FIRESTORE_PATHS.MAINTENANCE);
    const tempRef = doc(maintCollection); // let firestore generate secure id
    const tempId = `skew_${uid}_${tempRef.id}`;
    const ref = doc(maintCollection, tempId);

    let deleteQueued = false;
    const queueDelete = () => {
        deleteQueued = true;
        deleteDoc(ref).catch((e) => {
            console.warn("Failed to clean up clock skew document:", e);
        });
    };
    const overdue = isSecondProbe ? undefined : setTimeout(queueDelete, PROBE_ACK_TIMEOUT_MS);
    // Don't keep a Node.js process alive just for this timer
    (overdue as any)?.unref?.();

    try {
        await setDoc(ref, { t: serverTimestamp() });
        clearTimeout(overdue);
        if (!deleteQueued) {
            const snap = await getDoc(ref);
            const data = snap.data();

            // P1.6 FIX: Cleanup in finally ensures doc removed even on errors
            return offsetFromProbe(readProbeServerTime(data), Date.now());
        }
    } finally {
        clearTimeout(overdue);
        // P1.6 FIX: Always attempt cleanup to prevent orphaned docs
        if (!deleteQueued) queueDelete();
    }
    return probeClockSkew(db, path, uid, true);
}

/** Clock-skew measurements shared per Firestore instance (see sharedClockOffset) */
const sharedClockOffsets = new WeakMap<Firestore, Promise<number>>();

/**
 * Measures clock skew once per Firestore instance and shares the result.
 *
 * Skew is a property of the client, not of a document: every provider on
 * the same Firestore instance (root providers and subdocument providers
 * alike) reuses one measurement instead of spending its own 3 Firestore
 * ops. The first caller's path hosts the probe document.
 *
 * Like measureClockSkew, a failed measurement resolves to 0, but it is not
 * shared: the next caller measures again.
 *
 * @param db - Firestore instance
 * @param path - Base document path of the caller
 * @param uid - Unique client ID of the caller
 * @returns The offset in milliseconds (ServerTime - ClientTime).
 */
export function sharedClockOffset(
    db: Firestore,
    path: string,
    uid: string
): Promise<number> {
    let offset = sharedClockOffsets.get(db);
    if (!offset) {
        offset = probeClockSkew(db, path, uid).catch((e) => {
            sharedClockOffsets.delete(db);
            console.warn("Failed to measure clock skew:", e);
            return 0;
        });
        sharedClockOffsets.set(db, offset);
    }
    return offset;
}

/**
 * Configuration for lock operations.
 */
export interface LockConfig {
    /** Firestore instance */
    db: Firestore;
    /** Base document path */
    path: string;
    /** Unique client ID */
    uid: string;
    /** Lock time-to-live in milliseconds */
    lockTTL: number;
    /** 
     * P0.3 FIX: Pre-measured clock offset to avoid measuring on every lock attempt.
     * If provided, measureClockSkew is skipped (saves 3 Firestore ops).
     */
    cachedClockOffset?: number;
}

/**
 * The clock offset a lock operation judges ages with: the pre-measured
 * `cachedClockOffset` when the caller has one, else a fresh measurement
 * (which resolves to 0 when it fails, so this never rejects).
 */
async function resolveClockOffset(config: Pick<LockConfig, 'db' | 'path' | 'uid' | 'cachedClockOffset'>): Promise<number> {
    const { db, path, uid, cachedClockOffset } = config;
    return cachedClockOffset ?? await measureClockSkew(db, path, uid);
}

/**
 * Attempts to acquire a distributed lock for exclusive operations.
 * 
 * The lock uses a TTL-based expiry mechanism that's resilient to client
 * clock skew by using server timestamps for the createdAt field.
 * 
 * Lock acquisition succeeds if:
 * - No lock exists
 * - Existing lock is expired (age >= TTL)
 * - Existing lock is owned by us (re-entrant)
 * 
 * @param config - Lock configuration
 * @returns true if lock was successfully acquired, false otherwise
 * 
 * @example
 * ```typescript
 * const hasLock = await acquireLock({ db, path, uid, lockTTL: 60000 });
 * if (hasLock) {
 *   try {
 *     // Do exclusive work
 *   } finally {
 *     await releaseLock({ db, path, uid });
 *   }
 * }
 * ```
 */
export async function acquireLock(config: LockConfig): Promise<boolean> {
    const { db, path, uid, lockTTL } = config;

    // P0.3 FIX: Use cached offset if provided, otherwise measure (only on first call)
    const serverOffset = await resolveClockOffset(config);

    // Estimated Server Time
    const serverNow = estimateServerNow(Date.now(), serverOffset);
    const lockRef = doc(db, path, FIRESTORE_PATHS.LOCK_COMPACTION);

    try {
        return await runTransaction(db, async (transaction) => {
            const lockSnap = await transaction.get(lockRef);

            if (lockSnap.exists()) {
                const data = lockSnap.data();

                // Use estimated server time for check
                // If createdAt is valid timestamp (millis), use it.
                // Fallback: If createdAt is missing/invalid, treat as 0 (expired).
                if (isLockBusy({
                    createdAt: data.createdAt,
                    owner: data.owner,
                    uid,
                    serverNow,
                    lockTTL,
                })) {
                    return false; // Lock is busy
                }
            }

            // Lock is free, expired, or owned by us (re-entrant). Claim it.
            transaction.set(lockRef, {
                owner: uid,
                createdAt: serverTimestamp(), // Write authoritative Server Time
                expiresAt: serverTimestamp() // Debug only
            });

            return true;
        });
    } catch (e) {
        console.warn("Failed to acquire lock (contention):", e);
        return false;
    }
}

/**
 * Releases a lock only if we still own it.
 * 
 * Uses a transaction to safely check ownership before deleting,
 * preventing accidental deletion of another client's lock.
 * 
 * @param config - Lock configuration (only db, path, uid needed)
 * 
 * @example
 * ```typescript
 * await releaseLock({ db, path, uid, lockTTL: 0 }); // lockTTL not used
 * ```
 */
export async function releaseLock(config: Pick<LockConfig, 'db' | 'path' | 'uid'>): Promise<void> {
    const { db, path, uid } = config;
    const lockRef = doc(db, path, FIRESTORE_PATHS.LOCK_COMPACTION);

    try {
        await runTransaction(db, async (transaction) => {
            const lockSnap = await transaction.get(lockRef);
            if (lockSnap.exists() && lockSnap.data().owner === uid) {
                transaction.delete(lockRef);
            }
        });
    } catch (e) {
        console.warn("Failed to release lock:", e);
    }
}

/**
 * Checks if a lock is currently held and unexpired.
 * 
 * P1.1 FIX: Uses cachedClockOffset for accurate age calculation on
 * clients with clock skew. Without offset, the age may be incorrect.
 * 
 * Note: This is primarily used for debugging/diagnostics.
 * 
 * @param config - Lock configuration
 * @returns Object with lock status information
 */
export async function checkLockStatus(config: LockConfig): Promise<{
    exists: boolean;
    owner?: string;
    isExpired?: boolean;
    ageMs?: number;
}> {
    const { db, path, lockTTL } = config;
    const lockRef = doc(db, path, FIRESTORE_PATHS.LOCK_COMPACTION);

    try {
        const lockSnap = await getDoc(lockRef);

        if (!lockSnap.exists()) {
            return { exists: false };
        }

        const data = lockSnap.data();
        const createdAt = readLockCreatedAt(data.createdAt);

        // P1.1 FIX: Use cached clock offset for accurate age calculation
        const serverOffset = await resolveClockOffset(config);

        const ageMs = estimateServerNow(Date.now(), serverOffset) - createdAt;

        return {
            exists: true,
            owner: data.owner,
            isExpired: isLockExpired(ageMs, lockTTL),
            ageMs,
        };
    } catch (e) {
        console.warn("Failed to check lock status:", e);
        return { exists: false };
    }
}
