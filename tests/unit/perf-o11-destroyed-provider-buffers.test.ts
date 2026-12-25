/**
 * A destroyed provider the application still references (a React ref, a
 * closure) must not hold on to the data only a running provider needs:
 *
 * - the last history segment document initial sync read, kept as the
 *   cursor the history listener resumes from after a compaction. It
 *   carries the whole segment, up to 1 MB;
 * - after an epoch change, the updates buffered since. The fence keeps
 *   them from ever being saved ('epoch-changed' surfaces the local state).
 *
 * The fakes are plain functions: vi.fn() would retain what passes through.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as Y from 'yjs';
import type { SyncContext } from '../../src/sync';

const fake = vi.hoisted(() => ({
    lastHistoryDoc: null as object | null,
    changeEpoch: (() => undefined) as () => void,
}));

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/firestore')>()),
    getFirestore: () => ({ __fake: 'firestore' }),
}));

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/storage')>()),
    getStorage: () => ({ __fake: 'storage' }),
}));

vi.mock('../../src/sync', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../src/sync')>()),
    performInitialSync: async () => {
        const lastHistoryDoc = fake.lastHistoryDoc;
        fake.lastHistoryDoc = null;
        return {
            success: true, updatesApplied: 0, localUpdatesPushed: false, lastSyncedDoc: null,
            syncedUpdateCount: 0, lastHistoryDoc, snapshotVersion: null, epoch: 0,
        };
    },
    createUpdateListener: () => () => undefined,
    createSnapshotListener: (ctx: SyncContext) => {
        fake.changeEpoch = () => ctx.onEpochChanged?.(1);
        return () => undefined;
    },
    createHistoryListener: () => () => undefined,
}));

import { FireProvider } from '../../src/provider';

setFlagsFromString('--expose_gc');
const gc: () => void = runInNewContext('gc');

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** Collects garbage until `ref` is dropped, or gives up after a few rounds. */
async function collected(ref: WeakRef<object>): Promise<boolean> {
    for (let i = 0; i < 10; i++) {
        await tick(); // a WeakRef target survives the job that created or read it
        gc();
        if (ref.deref() === undefined) return true;
    }
    return false;
}

describe('a destroyed provider that is still referenced', () => {
    let provider: FireProvider;

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const open = async () => {
        provider = new FireProvider({
            firebaseApp: {} as any, ydoc: new Y.Doc(), path: 'docs/closed', cachedClockOffset: 0, maxWaitTime: 60_000,
        });
        await tick();
        expect(provider.synced).toBe(true);
    };

    it('drops the last history segment', async () => {
        const segment = new WeakRef((fake.lastHistoryDoc = { segment: new Uint8Array(1_000_000) }));
        await open();
        // Needed while running: the history listener resumes after it
        expect(await collected(segment)).toBe(false);

        await provider.destroy();
        expect(await collected(segment)).toBe(true);
        expect(provider.doc).toBeDefined();
    });

    it('drops updates the epoch fence keeps from being saved', async () => {
        await open();
        const updates: WeakRef<Uint8Array>[] = [];
        provider.doc.on('update', (update: Uint8Array) => { updates.push(new WeakRef(update)); });
        fake.changeEpoch();
        provider.doc.getText('t').insert(0, 'edit after the squash');
        expect(updates).toHaveLength(1);

        await provider.destroy();
        expect(await collected(updates[0])).toBe(true);
        expect(provider.doc.getText('t').toString()).toBe('edit after the squash');
    });
});
