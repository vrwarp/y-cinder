/**
 * An application may destroy the provider from its own 'update' listener,
 * e.g. on the edit that closes a document. The provider's listener can run
 * after it for that same event, so the final flush must not be decided
 * before the event is over: the edit would never reach the server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({ writes: [] as Record<string, any>[] }));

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
        addDoc: async (_ref: unknown, data: Record<string, any>) => {
            fake.writes.push(data);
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

describe('a provider destroyed from an update listener', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        fake.writes.length = 0;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('still flushes the edit being announced', async () => {
        const ydoc = new Y.Doc();
        const provider = new FireProvider({
            firebaseApp: {} as any, ydoc, path: 'docs/closing-edit', maxWaitTime: 50, cachedClockOffset: 0,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.synced).toBe(true);

        let destroyed: Promise<void> | undefined;
        ydoc.on('update', () => { destroyed ??= provider.destroy(); });
        ydoc.getMap('m').set('closed', true);
        expect(destroyed).toBeDefined();
        await vi.runOnlyPendingTimersAsync();
        await destroyed;

        const server = new Y.Doc();
        for (const data of fake.writes) Y.applyUpdate(server, data.update.toUint8Array());
        expect(server.getMap('m').toJSON()).toEqual({ closed: true });
        ydoc.destroy();
    });
});
