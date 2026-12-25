/**
 * Trimming a push must not do work its result does not need.
 *
 * withoutServerDeletions runs on every initial-sync push. A diff without
 * deletions (a large import, a first push) has nothing to trim, which its
 * last byte tells: walking its structs is wasted. And the delete-set of a
 * diff that has deletions starts where its structs end, so it need not be
 * encoded a second time to find that point: only the ranges that stay are.
 *
 * @file perf-o6-push-trim-cost.test.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const encoded = vi.hoisted(() => ({ ranges: [] as number[] }));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        encodeSnapshot: (snapshot: Parameters<typeof actual.encodeSnapshot>[0]) => {
            let ranges = 0;
            snapshot.ds.clients.forEach(items => { ranges += items.length; });
            encoded.ranges.push(ranges);
            return actual.encodeSnapshot(snapshot);
        },
    };
});

import * as Y from 'yjs';
import { withoutServerDeletions } from '../../src/update-metadata';

/** Counts the bytes read one by one, as every walk over an update does. */
function countingReads(bytes: Uint8Array): { bytes: Uint8Array; reads: () => number } {
    let reads = 0;
    const proxy = new Proxy(bytes, {
        get(target, prop) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    return { bytes: proxy, reads: () => reads };
}

describe('withoutServerDeletions cost', () => {
    beforeEach(() => { encoded.ranges = []; });

    it('does not walk a diff that carries no deletions', () => {
        const doc = new Y.Doc();
        for (let i = 0; i < 500; i++) doc.getMap('m').set(`k${i}`, i);
        const { bytes, reads } = countingReads(Y.encodeStateAsUpdate(doc));
        const getServerBlobs = vi.fn(() => []);

        expect(withoutServerDeletions(bytes, getServerBlobs)).toBe(bytes);
        expect(reads()).toBeLessThan(5);
        expect(getServerBlobs).not.toHaveBeenCalled();
    });

    it('encodes only the ranges it keeps', () => {
        const doc = new Y.Doc();
        const map = doc.getMap('m');
        for (let i = 0; i < 300; i++) {
            doc.transact(() => {
                map.set('hot', i); // tombstones the previous value
                map.set(`k${i}`, i); // keeps the ranges apart
            });
        }
        const server = Y.encodeStateAsUpdate(doc);
        const serverSV = Y.encodeStateVector(doc);
        map.set('hot', 'offline'); // one new deletion
        const diff = Y.encodeStateAsUpdate(doc, serverSV);
        const before = Y.decodeUpdate(diff);

        const trimmed = withoutServerDeletions(diff, () => [server]);
        // The new deletion extends the last server range or stands alone
        expect(encoded.ranges).toEqual([1]);

        const after = Y.decodeUpdate(trimmed);
        expect(after.structs.length).toBe(before.structs.length);
        const peer = new Y.Doc();
        Y.applyUpdate(peer, server);
        Y.applyUpdate(peer, trimmed);
        expect(peer.getMap('m').toJSON()).toEqual(map.toJSON());
        expect(Y.encodeStateAsUpdate(peer).byteLength).toBe(Y.encodeStateAsUpdate(doc).byteLength);
    });
});
