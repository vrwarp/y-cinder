/**
 * A provider destroyed with a save the server has not acknowledged must
 * become collectable once destroy() settles.
 *
 * Offline the SDK keeps a write queued and settles its promise only after
 * reconnecting. destroy() stops waiting at its deadline, but the save
 * itself kept waiting for the acknowledgement and so kept the provider and
 * its whole Y.Doc in memory: every document edited offline and closed
 * stayed there until the connection returned.
 *
 * Firestore is faked at the SDK boundary; its write promises stay pending
 * until the test settles them, as the SDK's write queue would. The fakes
 * are plain functions: vi.fn() would record and retain what it is given.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    /** The SDK's queue of unacknowledged writes. */
    queue: [] as Array<{ resolve: (value: unknown) => void; reject: (err: Error) => void }>,
}));

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/firestore')>()),
    getFirestore: () => ({ __fake: 'firestore' }),
    collection: () => ({ kind: 'collection' }),
    serverTimestamp: () => ({ serverTimestamp: true }),
    addDoc: () => new Promise((resolve, reject) => { fake.queue.push({ resolve, reject }); }),
}));

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/storage')>()),
    getStorage: () => ({ __fake: 'storage' }),
}));

vi.mock('../../src/sync', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../src/sync')>()),
    performInitialSync: async () => ({
        success: true, updatesApplied: 0, localUpdatesPushed: false, lastSyncedDoc: null,
        syncedUpdateCount: 0, lastHistoryDoc: null, snapshotVersion: null, epoch: 0,
    }),
    createUpdateListener: () => () => undefined,
    createSnapshotListener: () => () => undefined,
    createHistoryListener: () => () => undefined,
}));

import { FireProvider } from '../../src/provider';
import { DEFAULTS } from '../../src/types';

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

describe('destroy() with an unacknowledged save', () => {
    const flushTimeoutMs = DEFAULTS.DESTROY_FLUSH_TIMEOUT_MS;

    beforeAll(() => {
        // Garbage collection needs real timers: shorten the real deadline
        (DEFAULTS as { DESTROY_FLUSH_TIMEOUT_MS: number }).DESTROY_FLUSH_TIMEOUT_MS = 20;
    });

    afterAll(() => {
        (DEFAULTS as { DESTROY_FLUSH_TIMEOUT_MS: number }).DESTROY_FLUSH_TIMEOUT_MS = flushTimeoutMs;
    });

    beforeEach(() => {
        fake.queue.length = 0;
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const open = () => new FireProvider({
        firebaseApp: {} as any, ydoc: new Y.Doc(), path: 'docs/edited', cachedClockOffset: 0, maxWaitTime: 0,
    });

    /** Edits a document with a save in flight and one buffered, then closes it. */
    async function editAndClose(): Promise<WeakRef<Y.Doc>> {
        const provider = open();
        await tick();
        provider.doc.getText('t').insert(0, 'first');
        await vi.waitFor(() => expect(fake.queue).toHaveLength(1));
        provider.doc.getText('t').insert(5, ' second');
        await provider.destroy();
        return new WeakRef(provider.doc);
    }

    it('releases the document while the writes stay queued', async () => {
        const doc = await editAndClose();
        expect(fake.queue).toHaveLength(2);

        expect(await collected(doc)).toBe(true);
    });

    it('handles the writes settling later', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await editAndClose();

        // An unhandled rejection would fail the run
        fake.queue[0].resolve({ id: 'added' });
        fake.queue[1].reject(new Error('permission-denied'));
        await tick();
        expect(errors).toHaveBeenCalledTimes(1);
    });

    it('still waits for an acknowledgement that arrives in time', async () => {
        const provider = open();
        const saved: number[] = [];
        provider.on('saved', (at: number) => saved.push(at));
        await tick();
        provider.doc.getText('t').insert(0, 'edit');
        const destroyed = provider.destroy();
        await vi.waitFor(() => expect(fake.queue).toHaveLength(1));
        fake.queue[0].resolve({ id: 'added' });
        await destroyed;
        expect(saved).toHaveLength(1);
    });
});
