/**
 * Once the provider is epoch-fenced or destroyed no save follows, so
 * nothing may refill its update buffer or arm a save timer: neither a save
 * that was in flight and is rejected afterwards, nor a transaction whose
 * cleanup was already being delivered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    /** Rejects each write, in order; none settles by itself. */
    writes: [] as ((err: Error) => void)[],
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
        getDocs: async () => ({ docs: [], empty: true, size: 0, metadata: { fromCache: false }, forEach: () => {} }),
        getDoc: async () => ({ exists: () => false, data: () => undefined, metadata: { fromCache: false } }),
        addDoc: () => new Promise((_resolve, reject) => { fake.writes.push(reject); }),
        onSnapshot: () => () => {},
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    getStorage: vi.fn(() => ({})),
}));

import { FireProvider } from '../../src/provider';

describe('update buffer after saving has stopped', () => {
    let provider: FireProvider;
    let ydoc: Y.Doc;
    const buffered = () => (provider as any)._pendingUpdates as Uint8Array[];

    const create = async () => {
        provider = new FireProvider({
            firebaseApp: {} as any, ydoc, path: 'docs/teardown-buffer', maxWaitTime: 50, cachedClockOffset: 0,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.synced).toBe(true);
    };

    const destroy = async () => {
        const destroyed = provider.destroy();
        await vi.runOnlyPendingTimersAsync();
        await destroyed;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        fake.writes.length = 0;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        ydoc = new Y.Doc();
    });

    afterEach(async () => {
        await destroy();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const saveInFlight = async () => {
        await create();
        ydoc.getText('t').insert(0, 'in flight');
        await vi.advanceTimersByTimeAsync(50);
        expect(fake.writes).toHaveLength(1);
    };

    it('drops a batch rejected behind the epoch fence, and does not retry it', async () => {
        await saveInFlight();
        (provider as any)._handleEpochChanged(1);
        fake.writes[0](new Error('rejected'));
        await vi.advanceTimersByTimeAsync(0);

        expect(buffered()).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(fake.writes).toHaveLength(1);
    });

    it('still queues and retries a rejected batch while it is not fenced', async () => {
        await saveInFlight();
        fake.writes[0](new Error('rejected'));
        await vi.advanceTimersByTimeAsync(0);

        expect(buffered()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fake.writes).toHaveLength(2);
    });

    it('stays detached when destroyed by a listener of the same transaction', async () => {
        let armed = false;
        let destroyed: Promise<void> | undefined;
        // Registered first, so it runs ahead of the provider's own listener
        ydoc.on('afterTransactionCleanup', () => {
            if (armed) destroyed ??= provider.destroy();
        });
        await create();
        armed = true;

        ydoc.getText('t').insert(0, 'x');
        ydoc.getText('t').insert(1, 'y');
        expect(destroyed).toBeDefined();
        expect(buffered()).toHaveLength(0);
        expect((ydoc as any)._observers.has('update')).toBe(false);
    });
});
