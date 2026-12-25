/**
 * A re-sync (after a listener error) can still be reading the server when
 * this client's own squash commits and fences the provider. It must stop
 * there: whatever it still downloads belongs to a doc that never syncs
 * again, and its push would write the old epoch's data next to the new one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    writes: 0,
    mainDocReads: 0,
    listenerErrors: [] as ((err: Error) => void)[],
    /** When set, the next collection read waits for it. */
    parkedRead: null as Promise<void> | null,
    collectionReads: 0,
}));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    return {
        ...actual,
        getFirestore: vi.fn(() => ({})),
        collection: () => ({}),
        doc: () => ({}),
        query: () => ({}),
        orderBy: () => ({}),
        startAfter: () => ({}),
        limit: () => ({}),
        serverTimestamp: () => null,
        getDocs: async () => {
            fake.collectionReads++;
            await fake.parkedRead;
            return { docs: [], empty: true, size: 0, metadata: { fromCache: false }, forEach: () => {} };
        },
        getDoc: async () => {
            fake.mainDocReads++;
            return { exists: () => false, data: () => undefined, metadata: { fromCache: false } };
        },
        addDoc: async () => {
            fake.writes++;
            return { id: 'u' };
        },
        onSnapshot: (_target: unknown, _next: unknown, error: (err: Error) => void) => {
            fake.listenerErrors.push(error);
            return () => {};
        },
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    getStorage: vi.fn(() => ({})),
}));

vi.mock('../../src/compaction', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../src/compaction')>(),
    compact: vi.fn(async () => ({ success: true, type: 'none', updatesCompacted: 0, historySegmentsMerged: 0 })),
}));

vi.mock('../../src/squash', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../src/squash')>(),
    squashDocument: vi.fn(),
}));

import { FireProvider } from '../../src/provider';
import { squashDocument, type SquashResult } from '../../src/squash';

describe('a re-sync running when the provider is epoch-fenced', () => {
    let provider: FireProvider;
    let ydoc: Y.Doc;

    beforeEach(() => {
        vi.useFakeTimers();
        Object.assign(fake, { writes: 0, mainDocReads: 0, listenerErrors: [], parkedRead: null, collectionReads: 0 });
        for (const k of ['log', 'warn', 'error', 'debug'] as const) {
            vi.spyOn(console, k).mockImplementation(() => undefined);
        }
    });

    afterEach(async () => {
        const destroyed = provider.destroy();
        await vi.runOnlyPendingTimersAsync();
        await destroyed;
        ydoc.destroy();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it.each([
        ['stops reading and pushes nothing once fenced', true],
        ['still completes when the squash is refused', false],
    ])('%s', async (_label, squashCommits) => {
        ydoc = new Y.Doc();
        provider = new FireProvider({
            firebaseApp: {} as any, ydoc, path: 'docs/fenced-resync', maxWaitTime: 60_000, cachedClockOffset: 0,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.synced).toBe(true);

        let settleSquash!: (result: SquashResult) => void;
        vi.mocked(squashDocument).mockImplementationOnce(() => new Promise(resolve => { settleSquash = resolve; }));
        const squashed = provider.squash();
        await vi.advanceTimersByTimeAsync(0);
        ydoc.getMap('data').set('edit', 'made while the squash commits');

        // A listener fails; its re-sync parks in the first read
        let releaseRead!: () => void;
        fake.parkedRead = new Promise<void>(resolve => { releaseRead = resolve; });
        fake.collectionReads = fake.mainDocReads = 0;
        fake.listenerErrors[0](new Error('listen rejected'));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(fake.collectionReads).toBe(1);

        settleSquash(squashCommits ? { success: true, epoch: 1 } : { success: false, skippedReason: 'local-behind' });
        await squashed;
        releaseRead();
        await vi.advanceTimersByTimeAsync(1_000);

        expect({ collectionReads: fake.collectionReads, mainDocReads: fake.mainDocReads, writes: fake.writes, synced: provider.synced })
            .toEqual(squashCommits
                ? { collectionReads: 1, mainDocReads: 0, writes: 0, synced: false }
                : { collectionReads: 2, mainDocReads: 1, writes: 1, synced: true });
    });
});
