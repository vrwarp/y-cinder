/**
 * destroy() flushes a provider's own edits alongside its subdocuments'.
 *
 * The final flush used to start only once every subdocument provider had
 * been destroyed, i.e. after their writes were acknowledged. Each level of
 * nesting added a round trip, and offline, where no write is acknowledged,
 * the parent's edits reached the SDK's queue only when the 5 second
 * deadline expired: a tab closed before that lost them.
 *
 * Firestore is faked at the SDK boundary with writes that settle only when
 * the test acknowledges them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    /** Collection path of every write sent, in order. */
    writes: [] as string[],
    acknowledge: [] as Array<() => void>,
}));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    return {
        ...actual,
        getFirestore: vi.fn(() => ({ __fake: 'firestore' })),
        collection: (_db: unknown, ...parts: string[]) => ({ path: parts.join('/') }),
        serverTimestamp: () => ({ serverTimestamp: true }),
        addDoc: (target: { path: string }) => {
            fake.writes.push(target.path);
            return new Promise(resolve => { fake.acknowledge.push(() => resolve({ id: 'added' })); });
        },
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/storage')>()),
    getStorage: vi.fn(() => ({ __fake: 'storage' })),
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

import { FireProvider } from '../../src/provider';

describe('destroy() with buffered edits in a document and its subdocuments', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        fake.writes.length = 0;
        fake.acknowledge.length = 0;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('sends every level\'s edits without waiting for another level\'s ack', async () => {
        const root = new Y.Doc();
        const provider = new FireProvider({
            firebaseApp: {} as any,
            ydoc: root,
            path: 'docs/root',
            cachedClockOffset: 0,
            maxWaitTime: 60_000,
        });
        const child = new Y.Doc({ guid: 'child' });
        const grandchild = new Y.Doc({ guid: 'grandchild' });
        root.getMap('subdocs').set('child', child);
        child.getMap('subdocs').set('grandchild', grandchild);
        await vi.advanceTimersByTimeAsync(0);
        grandchild.getText('t').insert(0, 'edit');
        expect(fake.writes).toEqual([]); // all still in the debounce window

        let settled = false;
        const destroyed = provider.destroy().then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(0);

        // Nothing has been acknowledged, yet all three levels are written
        expect([...fake.writes].sort()).toEqual([
            'docs/root/subdocs/child/subdocs/grandchild/updates',
            'docs/root/subdocs/child/updates',
            'docs/root/updates',
        ]);

        // destroy() still waits for each of them
        fake.acknowledge[0]();
        fake.acknowledge[1]();
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(false);
        fake.acknowledge[2]();
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
        await destroyed;
        expect(fake.writes).toHaveLength(3);
    });
});
