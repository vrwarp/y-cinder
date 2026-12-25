/**
 * A fold does not keep the merged snapshot while its commit is pending.
 *
 * The raw snapshot is O(document), and once its upload settled only its
 * size is still logged. A commit the SDK has to repeat on a bad connection
 * can take far longer than one round trip.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as Y from 'yjs';

const merges = vi.hoisted(() => ({ candidate: undefined as WeakRef<object> | undefined }));

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/firestore')>(),
    ...(await import('./perf-o9-fake-server')).fakeFirestore,
}));
vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    ...(await import('./perf-o9-fake-server')).fakeStorage,
}));
vi.mock('../../src/merge-utils', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/merge-utils')>();
    return {
        ...actual,
        mergeUpdatesWithMetaAsync: async (...args: Parameters<typeof actual.mergeUpdatesWithMetaAsync>) => {
            const merged = await actual.mergeUpdatesWithMetaAsync(...args);
            // Its own buffer, as the merge worker's reply is
            const result = merged.result.slice();
            merges.candidate = new WeakRef(result.buffer);
            return { ...merged, result };
        },
    };
});

import { Bytes } from '@firebase/firestore';
import { compact } from '../../src/compaction';
import { server } from './perf-o9-fake-server';

const PATH = 'docs/candidate';

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;

beforeEach(() => {
    for (const method of ['log', 'debug', 'warn', 'error'] as const) {
        vi.spyOn(console, method).mockImplementation(() => {});
    }
    server.reset();
});

afterEach(() => {
    vi.restoreAllMocks();
});

it('frees the merged snapshot before the commit, and commits all of it', async () => {
    const ydoc = new Y.Doc();
    ydoc.getText('t').insert(0, 'compressible '.repeat(200));
    server.docs.set(`${PATH}/updates/u`, { update: Bytes.fromUint8Array(Y.encodeStateAsUpdate(ydoc)), createdAt: 1 });
    let held: boolean | undefined;
    server.onCommit = (writes) => {
        if (writes.some(w => w.path === PATH)) {
            collectGarbage();
            held = merges.candidate!.deref() !== undefined;
        }
        return null;
    };

    const result = await compact({
        db: {} as any, storage: {} as any, path: PATH, uid: 'me', lockTTL: 60_000, compactionLimit: 200,
        isDestroyed: () => false, cachedClockOffset: 0,
    });

    expect(result).toMatchObject({ success: true, type: 'snapshot', updatesCompacted: 1 });
    expect(held).toBe(false);
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, server.blobs.get(server.docs.get(PATH)!.snapshotStoragePath)!);
    expect(loaded.getText('t').toString()).toBe(ydoc.getText('t').toString());
});
