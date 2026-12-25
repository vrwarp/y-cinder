/**
 * An epoch-fenced provider never saves again, but stays alive until the
 * application has rebuilt its document. It must not keep every edit made
 * meanwhile in its save buffer, nor arm a save timer for each.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    writes: 0,
    /** The epoch the main document reports. */
    serverEpoch: 0,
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
        getDoc: async () => ({
            exists: () => fake.serverEpoch > 0,
            data: () => ({ epoch: fake.serverEpoch }),
            metadata: { fromCache: false },
        }),
        addDoc: async () => {
            fake.writes++;
            return { id: 'u' };
        },
        onSnapshot: () => () => {},
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    getStorage: vi.fn(() => ({})),
}));

import { FireProvider } from '../../src/provider';

describe('an epoch-fenced provider', () => {
    let provider: FireProvider;

    beforeEach(() => {
        vi.useFakeTimers();
        fake.writes = 0;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(async () => {
        const destroyed = provider.destroy();
        await vi.runOnlyPendingTimersAsync();
        await destroyed;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('retains neither buffered nor later edits, and surfaces them all in the event', async () => {
        fake.serverEpoch = 1;
        const ydoc = new Y.Doc();
        const text = ydoc.getText('t');
        text.insert(0, 'old epoch');
        provider = new FireProvider({
            firebaseApp: {} as any, ydoc, path: 'docs/fenced-buffer', maxWaitTime: 50, cachedClockOffset: 0,
        });
        const events: { epoch: number; localState: Uint8Array }[] = [];
        provider.on('epoch-changed', (e: any) => events.push(e));
        text.insert(text.length, ', buffered');
        expect((provider as any)._pendingUpdates).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(0);
        expect(events).toHaveLength(1);
        expect(events[0].epoch).toBe(1);
        const surfaced = new Y.Doc();
        Y.applyUpdate(surfaced, events[0].localState);
        expect(surfaced.getText('t').toString()).toBe('old epoch, buffered');

        for (let i = 0; i < 50; i++) text.insert(text.length, 'x');
        expect((provider as any)._pendingUpdates).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fake.writes).toBe(0);
    });
});
