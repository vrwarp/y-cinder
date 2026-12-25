/**
 * Reclaimed update blobs do not wait for the next cycle forever.
 *
 * A cycle leaves the blobs of the pointers it deleted, with their merged
 * payloads (over 1 MB each), to this client's next cycle. In a session
 * that went idle that cycle never came: the payloads stayed in memory,
 * and closing the tab orphaned the blobs in billed Storage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/firestore')>(),
    ...(await import('./perf-o9-fake-server')).fakeFirestore,
}));
vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    ...(await import('./perf-o9-fake-server')).fakeStorage,
}));

import { compact, reclaimUpdateBlobs } from '../../src/compaction';
import { endReclaimDeferral, UpdateBlobReclaim } from '../../src/storage-blobs';
import { fakeFirestore, server } from './perf-o9-fake-server';

const PATH = 'docs/reclaim';
const DEADLINE_MS = 2 * 60_000;

describe('deferred update blobs', () => {
    let deferredUpdateBlobs: UpdateBlobReclaim[];
    let ctx: Parameters<typeof reclaimUpdateBlobs>[0];

    beforeEach(() => {
        vi.useFakeTimers();
        for (const method of ['log', 'debug', 'warn', 'error'] as const) {
            vi.spyOn(console, method).mockImplementation(() => {});
        }
        server.reset();
        deferredUpdateBlobs = [];
        ctx = { storage: {} as any, isDestroyed: () => false, deferredUpdateBlobs };
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function merged(id: string): UpdateBlobReclaim {
        const path = `${PATH}/large_updates/${id}.bin`;
        const payload = new Uint8Array([0, 0]);
        server.blobs.set(path, payload);
        return { path, pointer: fakeFirestore.doc({}, PATH, 'updates', id) as any, payload };
    }

    it('are deleted and released at the deadline when no cycle follows', async () => {
        await reclaimUpdateBlobs(ctx, [merged('a')]);

        await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
        expect(deferredUpdateBlobs).toHaveLength(1);
        expect(server.blobs.size).toBe(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(deferredUpdateBlobs).toEqual([]);
        expect(server.blobs.size).toBe(0);
    });

    it('each get their full deferral', async () => {
        await reclaimUpdateBlobs(ctx, [merged('a')]);
        await vi.advanceTimersByTimeAsync(DEADLINE_MS / 2);
        await reclaimUpdateBlobs(ctx, [merged('b')]);

        await vi.advanceTimersByTimeAsync(DEADLINE_MS / 2);
        expect([...server.blobs.keys()]).toEqual([`${PATH}/large_updates/b.bin`]);
        expect(deferredUpdateBlobs.map(b => b.path)).toEqual([`${PATH}/large_updates/b.bin`]);
    });

    it('are left alone when something else took them first', async () => {
        await reclaimUpdateBlobs(ctx, [merged('a')]);
        deferredUpdateBlobs.splice(0); // a cycle or destroy() deletes them itself

        await vi.advanceTimersByTimeAsync(DEADLINE_MS);
        expect(server.count('deleteBlob')).toBe(0);
    });

    it('leave no timer behind once the deferral ends (destroy)', async () => {
        await reclaimUpdateBlobs(ctx, [merged('a')]);
        await reclaimUpdateBlobs(ctx, [merged('b')]);
        expect(vi.getTimerCount()).toBe(2);
        await endReclaimDeferral(deferredUpdateBlobs);
        expect(vi.getTimerCount()).toBe(0);
        expect(deferredUpdateBlobs).toHaveLength(2); // the caller's to delete
    });

    it('are waited for when a deadline already started deleting them', async () => {
        await reclaimUpdateBlobs(ctx, [merged('a')]);
        server.docs.set(`${PATH}/updates/a`, { updateStoragePath: `${PATH}/large_updates/a.bin`, createdAt: 1 });
        let finishUpload = () => {};
        server.onUpload = () => new Promise<void>(resolve => { finishUpload = resolve; });
        await vi.advanceTimersByTimeAsync(DEADLINE_MS);
        await vi.waitFor(() => expect(server.count('upload')).toBe(1));
        server.onUpload = null;

        let ended = false;
        const end = endReclaimDeferral(deferredUpdateBlobs).then(() => { ended = true; });
        await vi.advanceTimersByTimeAsync(0);
        expect(ended).toBe(false);
        finishUpload();
        await end;
    });

    it('are given back to a re-sent pointer before the next cycle lists the updates', async () => {
        await reclaimUpdateBlobs(ctx, [merged('a')]);
        server.docs.set(`${PATH}/updates/a`, { updateStoragePath: `${PATH}/large_updates/a.bin`, createdAt: 1 });
        let finishUpload = () => {};
        server.onUpload = () => new Promise<void>(resolve => { finishUpload = resolve; });
        await vi.advanceTimersByTimeAsync(DEADLINE_MS);
        await vi.waitFor(() => expect(server.count('upload')).toBe(1)); // restoring, still in flight
        server.onUpload = null;

        const cycle = compact({
            db: {} as any, storage: {} as any, path: PATH, uid: 'me', lockTTL: 60_000, compactionLimit: 200,
            isDestroyed: () => false, cachedClockOffset: 0, deferredUpdateBlobs,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(server.count('getDocs')).toBe(0);

        finishUpload();
        await cycle;
        expect(server.count('getDocs')).toBeGreaterThan(0);
        expect(server.count('download')).toBe(1);
    });
});
