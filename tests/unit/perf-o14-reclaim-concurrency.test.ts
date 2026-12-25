/**
 * deleteUpdateBlobs works on a bounded number of blobs and lets go of each
 * payload as soon as its own blob is dealt with.
 *
 * A compaction cycle can reclaim hundreds of offloaded updates, each entry
 * holding its merged payload (about 1 MB or more). All deletes used to
 * start in the same tick, and every payload stayed reachable until the
 * slowest request of the batch had settled.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** Deletes in flight, by path, settled by the test. */
const deletes = vi.hoisted(() => [] as Array<{ path: string; finish: () => void; fail: (err: Error) => void }>);
const uploads = vi.hoisted(() => [] as string[]);
/** Pointer ids getDocFromServer finds on the server. */
const livePointers = vi.hoisted(() => new Set<string>());
const pointerReads = vi.hoisted(() => [] as string[]);

vi.mock('@firebase/storage', () => ({
    ref: (_storage: unknown, path: string) => ({ fullPath: path }),
    deleteObject: (r: { fullPath: string }) => new Promise<void>((finish, fail) => {
        deletes.push({ path: r.fullPath, finish, fail });
    }),
    uploadBytes: async (r: { fullPath: string }) => { uploads.push(r.fullPath); },
    getMetadata: async () => ({}),
}));

vi.mock('@firebase/firestore', () => ({
    getDocFromServer: async (pointer: { id: string }) => {
        pointerReads.push(pointer.id);
        return { exists: () => livePointers.has(pointer.id) };
    },
}));

import { deleteUpdateBlobs, UpdateBlobReclaim } from '../../src/storage-blobs';

const entry = (i: number): UpdateBlobReclaim => ({
    path: `docs/a/large_updates/${i}.bin`,
    pointer: { id: `p${i}` } as any,
    payload: new Uint8Array([i & 0xff, 1, 2]),
});

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

describe('deleteUpdateBlobs', () => {
    beforeEach(() => {
        deletes.length = 0;
        uploads.length = 0;
        pointerReads.length = 0;
        livePointers.clear();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('deletes every blob of a large batch, a few at a time', async () => {
        const blobs = Array.from({ length: 50 }, (_, i) => entry(i));
        const done = deleteUpdateBlobs({} as any, blobs);

        let finished = 0;
        while (finished < 50) {
            expect(deletes.length - finished).toBeGreaterThan(1);
            expect(deletes.length - finished).toBeLessThanOrEqual(8);
            while (finished < deletes.length) deletes[finished++].finish();
            await settle();
        }
        await done;

        expect(new Set(deletes.map(d => d.path)).size).toBe(50);
        expect(pointerReads).toHaveLength(50);
        expect(uploads).toEqual([]);
    });

    it('lets go of the entries it has started, before the batch settles', async () => {
        const blobs = Array.from({ length: 20 }, (_, i) => entry(i));
        const done = deleteUpdateBlobs({} as any, blobs);
        await settle();

        // The batch only holds what no request is running for yet
        expect(deletes).toHaveLength(8);
        expect(blobs.map(b => b.path)).toEqual(
            Array.from({ length: 12 }, (_, i) => `docs/a/large_updates/${i + 8}.bin`)
        );

        for (let i = 0; i < 20; i++) {
            deletes[i].finish();
            await settle();
        }
        await done;
        expect(blobs).toEqual([]);
    });

    it('goes on after a failed delete and still restores the blob of a re-sent pointer', async () => {
        livePointers.add('p1').add('p2');
        const done = deleteUpdateBlobs({} as any, [entry(1), entry(2), entry(3)]);
        await settle();

        deletes[0].fail(new Error('not found'));
        deletes[1].finish();
        deletes[2].finish();
        await expect(done).resolves.toEqual([]);

        // No pointer check behind a failed delete: the blob is still there
        expect(pointerReads.sort()).toEqual(['p2', 'p3']);
        expect(uploads).toEqual(['docs/a/large_updates/2.bin']);
    });

    it('stops at the first sign that Storage is unreachable and hands back the rest', async () => {
        const blobs = Array.from({ length: 20 }, (_, i) => entry(i));
        const done = deleteUpdateBlobs({} as any, blobs);
        await settle();
        expect(deletes).toHaveLength(8);

        const unreachable = Object.assign(new Error('retry limit'), { code: 'storage/retry-limit-exceeded' });
        deletes[0].finish();
        await settle();
        deletes.slice(1).forEach(d => d.fail(unreachable));
        const left = await done;

        // The first finished; the 9th was the only other one ever attempted
        expect(deletes).toHaveLength(9);
        expect(left.map(b => b.path).sort()).toEqual(
            Array.from({ length: 19 }, (_, i) => `docs/a/large_updates/${i + 1}.bin`).sort()
        );
    });
});
