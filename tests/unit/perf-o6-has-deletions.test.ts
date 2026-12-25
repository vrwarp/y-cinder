/**
 * updateHasDeletions answers a yes/no question: it must not read, let alone
 * materialize, a whole delete-set to do so.
 *
 * Delta compaction asks it about a merge's dsUpdate, which holds no structs
 * but every deletion of the merged batch. Decoding that built one object
 * per deleted range on the main thread just to look at the client count.
 *
 * @file perf-o6-has-deletions.test.ts
 */

import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { updateHasDeletions } from '../../src/update-metadata';

/** Deletions only: `ranges` separate ones, as mergeUpdatesWithMeta derives them. */
function deletionsOnly(ranges: number): Uint8Array {
    const doc = new Y.Doc();
    const map = doc.getMap('m');
    for (let i = 0; i <= ranges; i++) {
        doc.transact(() => {
            map.set('hot', i); // tombstones the previous value
            map.set(`k${i}`, i); // keeps the ranges apart
        });
    }
    const update = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc));
    doc.destroy();
    return update;
}

/** The verdict and how many bytes were read, one by one, to reach it. */
function readsOf(update: Uint8Array): { verdict: boolean; reads: number } {
    let reads = 0;
    const counting = new Proxy(update, {
        get(target, prop) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    return { verdict: updateHasDeletions(counting), reads };
}

describe('updateHasDeletions cost', () => {
    it('stops at the first deleted range, however many follow', () => {
        const small = readsOf(deletionsOnly(5));
        const large = readsOf(deletionsOnly(2000));
        expect(small.verdict).toBe(true);
        expect(large.verdict).toBe(true);
        // Client counts and one client ID; the range count takes one more byte
        expect(large.reads).toBeLessThanOrEqual(small.reads + 2);
    });

    it('still finds no deletions in an update whose clients list none', () => {
        // 0 structs, 2 delete-set clients (7 and 8) without ranges
        const update = new Uint8Array([0, 2, 7, 0, 8, 0]);
        expect(Y.decodeUpdate(update).ds.clients.size).toBe(0);
        expect(updateHasDeletions(update)).toBe(false);
    });
});
