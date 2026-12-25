/**
 * destroy() settles only once the blobs it reclaims are gone.
 *
 * Blobs of compacted large updates are deleted by the next compaction or,
 * when none follows, by destroy(). It used to start those deletes in the
 * background and settle without them, so a process that ends after
 * `await provider.destroy()` (a serverless function, a script) left each
 * one in billed Storage for good: nothing else knows about them.
 *
 * Storage is faked with deletes that settle only when the test says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    deletes: [] as string[],
    finishDelete: [] as Array<() => void>,
}));

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/firestore')>()),
    getFirestore: vi.fn(() => ({ __fake: 'firestore' })),
}));

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/storage')>()),
    getStorage: vi.fn(() => ({ __fake: 'storage' })),
    ref: (_storage: unknown, path: string) => ({ path }),
    deleteObject: (target: { path: string }) => {
        fake.deletes.push(target.path);
        return new Promise<void>(resolve => { fake.finishDelete.push(resolve); });
    },
}));

vi.mock('../../src/sync', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../src/sync')>()),
    performInitialSync: vi.fn(async () => ({
        success: true, updatesApplied: 0, localUpdatesPushed: false, lastSyncedDoc: null,
        syncedUpdateCount: 0, lastHistoryDoc: null, snapshotVersion: null, epoch: 0,
    })),
    createUpdateListener: vi.fn(() => () => undefined),
    createSnapshotListener: vi.fn(() => () => undefined),
    createHistoryListener: vi.fn(() => () => undefined),
}));

// A compaction that leaves the blob of one merged pointer to the next cycle
vi.mock('../../src/compaction', () => ({
    compact: vi.fn(async (ctx: any) => {
        ctx.deferredUpdateBlobs.push({ path: 'large_updates/merged' });
        return { success: true, type: 'delta', updatesCompacted: 1, historySegmentsMerged: 0 };
    }),
}));

import { FireProvider } from '../../src/provider';
import { DEFAULTS } from '../../src/types';

describe('destroy() after a compaction that left blobs to reclaim', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        fake.deletes.length = 0;
        fake.finishDelete.length = 0;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    async function destroyAfterCompaction() {
        const provider = new FireProvider({
            firebaseApp: {} as any,
            ydoc: new Y.Doc(),
            path: 'docs/reclaim',
            cachedClockOffset: 0,
        });
        await vi.advanceTimersByTimeAsync(0);
        await provider.compact();
        expect(fake.deletes).toEqual([]);

        const state = { settled: false };
        void provider.destroy().then(() => { state.settled = true; });
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.deletes).toEqual(['large_updates/merged']);
        return state;
    }

    it('waits for the deletes', async () => {
        const state = await destroyAfterCompaction();
        expect(state.settled).toBe(false);

        fake.finishDelete[0]();
        await vi.advanceTimersByTimeAsync(0);
        expect(state.settled).toBe(true);
    });

    it('gives up on them at the flush deadline (offline)', async () => {
        const state = await destroyAfterCompaction();

        await vi.advanceTimersByTimeAsync(DEFAULTS.DESTROY_FLUSH_TIMEOUT_MS - 1);
        expect(state.settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(state.settled).toBe(true);
    });
});
