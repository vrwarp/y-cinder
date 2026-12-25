/**
 * A fold does not keep its query results while it merges and uploads.
 *
 * The SDK stores a Bytes field as a binary string, so the snapshots of the
 * updates and history queries are another copy of every payload the fold
 * merges, and the uploads can take minutes on a slow link.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as Y from 'yjs';

const queried = vi.hoisted(() => ({ results: [] as WeakRef<object>[] }));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const { fakeFirestore } = await import('./perf-o9-fake-server');
    return {
        ...await importOriginal<typeof import('@firebase/firestore')>(),
        ...fakeFirestore,
        getDocs: async (q: any) => {
            const snap = await fakeFirestore.getDocs(q);
            for (const held of [snap, ...snap.docs]) queried.results.push(new WeakRef(held));
            return snap;
        },
    };
});
vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    ...(await import('./perf-o9-fake-server')).fakeStorage,
}));

import { Bytes } from '@firebase/firestore';
import { compact } from '../../src/compaction';
import { server } from './perf-o9-fake-server';

const PATH = 'docs/query-results';

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;

beforeEach(() => {
    for (const method of ['log', 'debug', 'warn', 'error'] as const) {
        vi.spyOn(console, method).mockImplementation(() => {});
    }
    server.reset();
    queried.results.length = 0;
});

afterEach(() => {
    vi.restoreAllMocks();
});

it.each([
    ['updates and history', 1],
    ['history alone', 0],
])('frees the query results of a fold of %s before its uploads', async (_name, updates) => {
    const ydoc = new Y.Doc();
    const edits = [0, 1, 2].map((n) => {
        const before = Y.encodeStateVector(ydoc);
        ydoc.getMap('m').set(`k${n}`, n);
        return Bytes.fromUint8Array(Y.encodeStateAsUpdate(ydoc, before));
    });
    const inHistory = edits.length - updates;
    edits.slice(0, inHistory).forEach((segment, i) => server.docs.set(`${PATH}/history/h${i}`, { segment, startTime: i }));
    edits.slice(inHistory).forEach((update, i) => server.docs.set(`${PATH}/updates/u${i}`, { update, createdAt: i }));
    let held = -1;
    server.onUpload = async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        collectGarbage();
        held = queried.results.filter(result => result.deref() !== undefined).length;
    };

    const result = await compact({
        db: {} as any, storage: {} as any, path: PATH, uid: 'me', lockTTL: 60_000, compactionLimit: 200,
        isDestroyed: () => false, cachedClockOffset: 0,
    });

    expect(result).toMatchObject({ success: true, type: 'snapshot', updatesCompacted: updates, historySegmentsMerged: inHistory });
    expect(queried.results.length).toBeGreaterThan(edits.length);
    expect(held).toBe(0);
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, server.blobs.get(server.docs.get(PATH)!.snapshotStoragePath)!);
    expect(loaded.getMap('m').toJSON()).toEqual(ydoc.getMap('m').toJSON());
});
