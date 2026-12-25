/**
 * Performance regression: catching up from a small snapshot must not start
 * the merge worker (a second JS realm with its own Yjs) nor wait for a
 * round trip to it. Stripping a few KB on the main thread is cheaper than
 * posting them.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Y from 'yjs';
import { toBase64 } from 'lib0/buffer';
import { diffUpdateAsync, isWorkerMergeAvailable } from '../../src/merge-utils';

vi.mock('../../src/merge-utils', () => ({
    isWorkerMergeAvailable: vi.fn(() => true),
    diffUpdateAsync: vi.fn(async (update: Uint8Array, sv: Uint8Array) => Y.diffUpdate(update, sv)),
}));

import { diffSnapshotForLocal, SNAPSHOT_DIFF_WORKER_MIN_BYTES } from '../../src/sync-helpers';

/** A server holding `count` entries of `size` characters; local lacks the last. */
const behindByOne = (count: number, size: number) => {
    const server = new Y.Doc();
    server.clientID = 1;
    const map = server.getMap('m');
    for (let i = 0; i < count - 1; i++) map.set(`k${i}`, 'x'.repeat(size));
    const local = new Y.Doc();
    Y.applyUpdate(local, Y.encodeStateAsUpdate(server));
    map.set('last', 'missing locally');
    const snapshot = Y.encodeStateAsUpdate(server);
    return { server, local, snapshot, data: { stateVector: toBase64(Y.encodeStateVector(server)) } };
};

beforeEach(() => {
    vi.mocked(isWorkerMergeAvailable).mockClear();
    vi.mocked(diffUpdateAsync).mockClear();
});

describe('diffSnapshotForLocal: small snapshots', () => {
    it('strips a small snapshot without touching the merge worker', async () => {
        const { server, local, snapshot, data } = behindByOne(20, 10);
        expect(snapshot.byteLength).toBeLessThan(SNAPSHOT_DIFF_WORKER_MIN_BYTES);

        const diff = await diffSnapshotForLocal(snapshot, data, local);

        expect(diff).toEqual(Y.diffUpdate(snapshot, Y.encodeStateVector(local)));
        expect(diff.byteLength).toBeLessThan(snapshot.byteLength);
        expect(isWorkerMergeAvailable).not.toHaveBeenCalled();
        expect(diffUpdateAsync).not.toHaveBeenCalled();
        Y.applyUpdate(local, diff);
        expect(local.getMap('m').toJSON()).toEqual(server.getMap('m').toJSON());
    });

    it('still diffs a large snapshot in the merge worker', async () => {
        const { local, snapshot, data } = behindByOne(20, 5000);
        expect(snapshot.byteLength).toBeGreaterThan(SNAPSHOT_DIFF_WORKER_MIN_BYTES);

        const diff = await diffSnapshotForLocal(snapshot, data, local);

        expect(diffUpdateAsync).toHaveBeenCalledTimes(1);
        expect(diff.byteLength).toBeLessThan(snapshot.byteLength);
    });
});
