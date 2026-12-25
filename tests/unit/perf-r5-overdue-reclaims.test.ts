/**
 * A cycle waits for every overdue reclaim, not only the latest.
 *
 * Reclaims started by their deadline run on their own, and a slow one can
 * outlast the next. A cycle that lists the updates before it has given a
 * re-sent pointer its blob back finds a pointer without a blob, and fails
 * as if the update were lost.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/firestore')>(),
    ...(await import('./perf-o9-fake-server')).fakeFirestore,
}));
vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    ...(await import('./perf-o9-fake-server')).fakeStorage,
}));

import { compact, reclaimUpdateBlobs } from '../../src/compaction';
import { UpdateBlobReclaim } from '../../src/storage-blobs';
import { fakeFirestore, server } from './perf-o9-fake-server';

const PATH = 'docs/overdue';
const DEADLINE_MS = 2 * 60_000;

beforeEach(() => {
    vi.useFakeTimers();
    for (const method of ['log', 'debug', 'warn', 'error'] as const) {
        vi.spyOn(console, method).mockImplementation(() => {});
    }
    server.reset();
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

function merged(id: string): UpdateBlobReclaim {
    const path = `${PATH}/large_updates/${id}.bin`;
    const payload = new Uint8Array([0, 0]);
    server.blobs.set(path, payload);
    return { path, pointer: fakeFirestore.doc({}, PATH, 'updates', id) as any, payload };
}

it('a cycle lists the updates only once every overdue reclaim has settled', async () => {
    const deferredUpdateBlobs: UpdateBlobReclaim[] = [];
    const ctx = { storage: {} as any, isDestroyed: () => false, deferredUpdateBlobs };
    await reclaimUpdateBlobs(ctx, [merged('a')]);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS / 2);
    await reclaimUpdateBlobs(ctx, [merged('b')]);

    // The first one gives a re-sent pointer its blob back, slowly
    server.docs.set(`${PATH}/updates/a`, { updateStoragePath: `${PATH}/large_updates/a.bin`, createdAt: 1 });
    let finishUpload = () => {};
    server.onUpload = () => new Promise<void>(resolve => { finishUpload = resolve; });
    await vi.advanceTimersByTimeAsync(DEADLINE_MS / 2);
    await vi.waitFor(() => expect(server.count('upload')).toBe(1));
    server.onUpload = null;
    // The second one starts and settles meanwhile
    await vi.advanceTimersByTimeAsync(DEADLINE_MS / 2);
    expect(server.calls).toContain(`deleteBlob ${PATH}/large_updates/b.bin`);

    const cycle = compact({
        db: {} as any, storage: {} as any, path: PATH, uid: 'me', lockTTL: 60_000, compactionLimit: 200,
        isDestroyed: () => false, cachedClockOffset: 0, deferredUpdateBlobs,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(server.count('getDocs')).toBe(0);

    finishUpload();
    expect((await cycle).success).toBe(true);
    expect(server.count('getDocs')).toBeGreaterThan(0);
});
