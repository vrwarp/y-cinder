/**
 * A fold whose oldest history all belongs to an old epoch has nothing to
 * merge: the pending updates wait, as history extends past what one fold
 * takes. It must remove those segments, so that the next cycle gets on
 * with the updates, and not upload a snapshot that it never commits.
 */
import { beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/firestore')>(),
    ...(await import('./perf-o9-fake-server')).fakeFirestore,
}));
vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    ...(await import('./perf-o9-fake-server')).fakeStorage,
}));

import { Bytes } from '@firebase/firestore';
import { compact } from '../../src/compaction';
import { DEFAULTS } from '../../src/types';
import { server } from './perf-o9-fake-server';

const PATH = 'docs/stale-history';
const SNAPSHOT = `${PATH}/snapshot_e1_v3_x.bin`;

const cycle = () => compact({
    db: {} as any, storage: {} as any, path: PATH, uid: 'me', lockTTL: 60_000, compactionLimit: 200,
    isDestroyed: () => false, cachedClockOffset: 0,
});

beforeEach(() => {
    for (const method of ['log', 'debug', 'warn', 'error'] as const) {
        vi.spyOn(console, method).mockImplementation(() => {});
    }
    server.reset();
});

it('removes the old-epoch segments and uploads no snapshot', async () => {
    const ydoc = new Y.Doc();
    ydoc.getMap('m').set('a', 1);
    const base = Y.encodeStateAsUpdate(ydoc);
    server.blobs.set(SNAPSHOT, base);
    server.docs.set(PATH, { snapshotStoragePath: SNAPSHOT, version: 3, epoch: 1 });
    const segment = Bytes.fromUint8Array(base);
    for (let i = 0; i <= DEFAULTS.MAX_COMPACTION_HISTORY; i++) {
        server.docs.set(`${PATH}/history/h${String(i).padStart(4, '0')}`, { segment, startTime: i, epoch: 0 });
    }
    const before = Y.encodeStateVector(ydoc);
    ydoc.getMap('m').set('b', 2);
    server.docs.set(`${PATH}/updates/u`, {
        update: Bytes.fromUint8Array(Y.encodeStateAsUpdate(ydoc, before)), createdAt: 1, epoch: 1,
    });

    const first = await cycle();

    expect(first).toMatchObject({ success: true, updatesCompacted: DEFAULTS.MAX_COMPACTION_HISTORY });
    expect(server.count('upload')).toBe(0);
    expect(server.list(`${PATH}/history`)).toHaveLength(1);
    expect(server.list(`${PATH}/updates`)).toHaveLength(1);

    const second = await cycle();

    expect(second).toMatchObject({ success: true, updatesCompacted: 1 });
    expect(server.list(`${PATH}/updates`)).toHaveLength(0);
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, server.blobs.get(server.docs.get(PATH)!.snapshotStoragePath)!);
    server.list(`${PATH}/history`).filter(([, h]) => h.epoch === 1).forEach(([, h]) => Y.applyUpdate(loaded, h.segment.toUint8Array()));
    expect(loaded.getMap('m').toJSON()).toEqual({ a: 1, b: 2 });
});
