/**
 * An emitter calls the listeners it had when the event started: destroying
 * the provider from an 'afterTransactionCleanup' listener still runs the
 * provider's own listener for that event. It must not attach the provider
 * to the document again, where every later edit would be encoded for it and
 * kept in its buffer for good.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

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
        getDocs: async () => ({ docs: [], empty: true, size: 0, metadata: { fromCache: false }, forEach: () => {} }),
        getDoc: async () => ({ exists: () => false, data: () => undefined, metadata: { fromCache: false } }),
        addDoc: async () => ({ id: 'u' }),
        onSnapshot: () => () => {},
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    getStorage: vi.fn(() => ({})),
}));

import { FireProvider } from '../../src/provider';

describe('a provider destroyed while a transaction is cleaned up', () => {
    let provider: FireProvider;
    let ydoc: Y.Doc;

    beforeEach(() => { vi.useFakeTimers(); });

    afterEach(() => {
        ydoc.destroy();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('stays detached from the document', async () => {
        ydoc = new Y.Doc();
        let destroyed: Promise<void> | undefined;
        // Registered before the provider's own listener
        ydoc.on('afterTransactionCleanup', (tr: Y.Transaction) => {
            if (tr.origin === 'app') destroyed = provider.destroy();
        });
        provider = new FireProvider({
            firebaseApp: {} as any, ydoc, path: 'docs/late-cleanup', maxWaitTime: 50, cachedClockOffset: 0,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.synced).toBe(true);
        ydoc.transact(() => { ydoc.getMap('m').set('k', 0); }, 'app');
        expect(destroyed).toBeDefined();
        await vi.runOnlyPendingTimersAsync();
        await destroyed;

        for (let i = 1; i <= 10; i++) ydoc.getMap('m').set('k', i);
        expect(ydoc._observers.has('update')).toBe(false);
        expect((provider as any)._pendingUpdates).toHaveLength(0);
    });
});
