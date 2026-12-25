/**
 * A deadline reclaim that cannot reach Storage must keep its blobs listed
 * for the next cycle: the pointers are gone, so dropping them orphans the
 * blobs in billed Storage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const offline = vi.hoisted(() => ({ value: false }));

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/firestore')>(),
    ...(await import('./perf-o9-fake-server')).fakeFirestore,
}));
vi.mock('@firebase/storage', async (importOriginal) => {
    const { fakeStorage } = await import('./perf-o9-fake-server');
    return {
        ...await importOriginal<typeof import('@firebase/storage')>(),
        ...fakeStorage,
        deleteObject: async (ref: any) => {
            if (offline.value) throw Object.assign(new Error('offline'), { code: 'storage/retry-limit-exceeded' });
            await fakeStorage.deleteObject(ref);
        },
    };
});

import { reclaimUpdateBlobs } from '../../src/compaction';
import { UpdateBlobReclaim } from '../../src/storage-blobs';
import { server } from './perf-o9-fake-server';

describe('a deadline reclaim with Storage unreachable', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        server.reset();
        offline.value = true;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('lists the blobs again for the next cycle', async () => {
        const deferredUpdateBlobs: UpdateBlobReclaim[] = [];
        const ctx = { storage: {} as any, isDestroyed: () => false, deferredUpdateBlobs };
        await reclaimUpdateBlobs(ctx, [{ path: 'docs/a.bin' }, { path: 'docs/b.bin' }]);

        await vi.advanceTimersByTimeAsync(2 * 60_000);

        expect(deferredUpdateBlobs.map(b => b.path).sort()).toEqual(['docs/a.bin', 'docs/b.bin']);
    });
});
