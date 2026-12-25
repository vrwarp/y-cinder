/**
 * Update Buffer Module
 *
 * Merges the local updates FireProvider buffers between saves.
 *
 * `Y.mergeUpdates` re-sorts one decoder per input for every struct it
 * writes, so merging N keystroke-sized updates in a single call is O(N²):
 * about 1.5 s for 10,000 of them (a bulk import, or half an hour of
 * offline typing), quadrupling with every doubling, on the main thread.
 * Merging them in small groups keeps the cost linear and yields the same
 * update.
 *
 * @module update-buffer
 */

import * as Y from "yjs";

/**
 * Most buffered updates merged by one `Y.mergeUpdates` call, and how many
 * unmerged ones the buffer holds before it merges them.
 */
export const UPDATE_MERGE_GROUP = 128;

/**
 * Merges buffered updates, given in arrival order, into one.
 *
 * The first entry can be a failed batch put back for its retry, as large
 * as the document, so it joins only the last merge instead of being
 * decoded once per level.
 *
 * @param updates - At least one update; the array is not modified
 * @returns The merged update (the entry itself when there is only one)
 */
export function mergeBufferedUpdates(updates: Uint8Array[]): Uint8Array {
    let level = updates;
    while (level.length > UPDATE_MERGE_GROUP) {
        const next = [level[0]];
        for (let i = 1; i < level.length; i += UPDATE_MERGE_GROUP) {
            next.push(mergeGroup(level.slice(i, i + UPDATE_MERGE_GROUP)));
        }
        level = next;
    }
    return mergeGroup(level);
}

function mergeGroup(updates: Uint8Array[]): Uint8Array {
    return updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
}
