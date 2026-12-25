/**
 * Pure preconditions and derivations for the squash protocol.
 *
 * A squash rebuilds the document into a brand-new id space, so its
 * preconditions are unusually unforgiving: squashing while the local
 * client is behind the server silently DROPS whatever it had not yet
 * received, with no error anywhere. Those checks lived inside
 * squashDocument between Firestore reads and so were reachable only
 * through the emulator suite. Nothing here touches the Firestore SDK.
 */
import * as Y from 'yjs';
import { fromBase64 } from 'lib0/buffer';

/**
 * Whether the local state vector covers a remote one encoded as base64.
 *
 * An absent state vector counts as covered — there is nothing to be behind
 * of. An unparseable one counts as NOT covered, which blocks the squash:
 * the safe direction, since proceeding would risk dropping data we cannot
 * prove we hold.
 *
 * @param localSV - The local document's state vector.
 * @param svB64 - The remote state vector, base64 encoded.
 * @returns true when the local document is at or ahead of the remote.
 */
export function stateVectorCovers(localSV: Map<number, number>, svB64: string | undefined): boolean {
    if (!svB64) {
        return true;
    }
    try {
        const remote = Y.decodeStateVector(fromBase64(svB64));

        for (const [client, clock] of remote) {
            if ((localSV.get(client) || 0) < clock) {
                return false;
            }
        }

        return true;
    } catch {
        return false;
    }
}

/**
 * Whether the local document already holds everything one pending
 * update/history document contributes.
 *
 * Three cases in priority order: explicit per-client clocks (the cheapest
 * and most precise), a state vector, or neither — and "neither" is
 * deliberately conservative. A document carrying a payload we cannot
 * verify against blocks the squash rather than being assumed known.
 *
 * @param localSV - The local document's state vector.
 * @param data - The pending document's data.
 * @returns true when the local document provably covers it.
 */
export function localCoversPendingDoc(
    localSV: Map<number, number>,
    data: Record<string, any> | null | undefined,
): boolean {
    const ids: number[] = data?.clientIDs || [];
    const clocks: number[] = data?.clientClocks || [];

    if (ids.length === clocks.length && ids.length > 0) {
        for (let i = 0; i < ids.length; i += 1) {
            if ((localSV.get(ids[i]) || 0) < clocks[i]) {
                return false;
            }
        }

        return true;
    }

    if (data?.stateVector) {
        return stateVectorCovers(localSV, data.stateVector);
    }

    if (data?.update || data?.segment || data?.updateStoragePath) {
        // Carries data but offers no way to verify it: refuse to squash.
        return false;
    }

    return true;
}

/**
 * Whether the local document has applied every deletion one server blob
 * carries.
 *
 * State vectors do not advance on deletion, so the checks above cannot see
 * a deletion the squasher never received: a delete-only fold leaves the
 * snapshot state vector unchanged, and a delete-only delta segment's state
 * vector is empty. Squashing anyway clones the deleted content into the
 * new epoch. Only deletions of structs the local document holds matter —
 * the clone cannot resurrect anything else, and holding fewer structs than
 * the server is what the state-vector checks catch. An unparseable blob
 * counts as NOT covered.
 *
 * @param ydoc - The local document.
 * @param blob - A pending update/segment, or the snapshot's delete-set
 *               fingerprint (a structs-empty update).
 * @param encodedSV - The document's encoded state vector, for a caller
 *                    checking several blobs.
 * @returns true when every deletion of a locally held struct is applied.
 */
export function localCoversDeletions(
    ydoc: Y.Doc,
    blob: Uint8Array,
    encodedSV: Uint8Array = Y.encodeStateVector(ydoc),
): boolean {
    try {
        // Only the delete-set matters, which trails the structs. A diff
        // carries it complete and drops the structs held locally while
        // reading them one by one; decoding the blob itself materializes
        // them all, some 25 times its size. Not worth it for a blob
        // smaller than the vector the diff has to decode.
        const { ds } = Y.decodeUpdate(blob.byteLength > encodedSV.byteLength ? Y.diffUpdate(blob, encodedSV) : blob);

        for (const [client, deletions] of ds.clients) {
            const structs = ydoc.store.clients.get(client);
            if (!structs) {
                continue;
            }
            const held = Y.getState(ydoc.store, client);

            for (const { clock, len } of deletions) {
                const end = Math.min(clock + len, held);
                if (clock >= end) {
                    continue;
                }
                for (let i = Y.findIndexSS(structs, clock); i < structs.length && structs[i].id.clock < end; i += 1) {
                    if (!structs[i].deleted) {
                        return false;
                    }
                }
            }
        }

        return true;
    } catch {
        return false;
    }
}

/**
 * Whether the server holds more pending work than one transaction can
 * fold, meaning a normal compaction must run first.
 *
 * @param params - Pending counts and their per-transaction ceilings.
 * @returns true when the document is not quiescent enough to squash.
 */
export function isNotQuiescent(params: {
    updateCount: number;
    historyCount: number;
    maxUpdates: number;
    maxHistory: number;
}): boolean {
    const { updateCount, historyCount, maxUpdates, maxHistory } = params;

    return updateCount > maxUpdates || historyCount > maxHistory;
}

/** The main document's optimistic-concurrency fields. */
export interface VersionEpoch {
    version: number;
    epoch: number;
}

/**
 * Reads version and epoch, defaulting both to 0 for a document that
 * predates them or does not exist.
 *
 * @param data - Main document data.
 * @returns The version and epoch.
 */
export function readVersionEpoch(data: Record<string, any> | null | undefined): VersionEpoch {
    return {
        version: typeof data?.version === 'number' ? data.version : 0,
        epoch: typeof data?.epoch === 'number' ? data.epoch : 0,
    };
}

/**
 * Whether the main document changed under us between the pre-upload read
 * and the commit transaction.
 *
 * Either field moving means another client compacted or squashed while we
 * were uploading, and committing would clobber their work.
 *
 * @param observed - What the transaction just read.
 * @param expected - What we read before uploading.
 * @returns true when the squash must abort.
 */
export function isSquashPreempted(observed: VersionEpoch, expected: VersionEpoch): boolean {
    return observed.version !== expected.version || observed.epoch !== expected.epoch;
}

/**
 * Whether the lock document still shows us as the owner.
 *
 * @param lockData - The lock document's data, or undefined when absent.
 * @param uid - This client's id.
 * @returns true when we still hold the lock.
 */
export function stillHoldsLock(lockData: Record<string, any> | null | undefined, uid: string): boolean {
    return Boolean(lockData) && lockData?.owner === uid;
}

/**
 * The Cloud Storage path for a squashed snapshot.
 *
 * Epoch and version both appear so a squash never overwrites the blob a
 * previous epoch's readers may still be fetching. The per-attempt id keeps
 * two squashers racing from the same version apart: the blob is uploaded
 * before the lock-checked commit, so one whose lease lapsed mid-upload
 * would otherwise replace the snapshot the winner just committed.
 *
 * @param basePath - The document's base path.
 * @param epoch - The new epoch.
 * @param version - The new version.
 * @param attemptId - Unique to this squash attempt.
 * @returns The storage object path.
 */
export function squashSnapshotPath(basePath: string, epoch: number, version: number, attemptId: string): string {
    return `${basePath}/snapshot_e${epoch}_v${version}_${attemptId}.bin`;
}
