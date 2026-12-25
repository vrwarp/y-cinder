/**
 * Yjs encodes a transaction into an update whenever anything listens for
 * 'update'. The provider drops remote transactions, so its own listener
 * must not have each of them (on a cold start, the whole document) encoded
 * again, and must still see every local edit.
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
import { FIREBASE_ORIGINS } from '../../src/types';

describe('remote transactions are not encoded for the provider', () => {
    let provider: FireProvider;
    let ydoc: Y.Doc;
    let remote: Y.Doc;
    /** Origins of the transactions Yjs encoded into an 'update' event. */
    let encoded: unknown[];

    beforeEach(async () => {
        vi.useFakeTimers();
        fake.writes.length = 0;
        ydoc = new Y.Doc();
        encoded = [];
        const emit = ydoc.emit.bind(ydoc) as (name: any, args: any) => void;
        vi.spyOn(ydoc, 'emit').mockImplementation(((name: string, args: any[]) => {
            if (name === 'update') encoded.push(args[1]);
            emit(name, args);
        }) as any);
        remote = new Y.Doc();
        remote.getText('t').insert(0, 'remote');
        provider = new FireProvider({
            firebaseApp: {} as any, ydoc, path: 'docs/remote-encode', maxWaitTime: 50, cachedClockOffset: 0,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.synced).toBe(true);
    });

    afterEach(async () => {
        const destroyed = provider.destroy();
        await vi.runOnlyPendingTimersAsync();
        await destroyed;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const saved = () => {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
        for (const data of fake.writes) Y.applyUpdate(doc, data.update.toUint8Array());
        return doc;
    };

    it.each(Object.values(FIREBASE_ORIGINS))('%s', async (origin) => {
        Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote), origin);
        remote.getText('t').insert(6, ' more');
        Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(ydoc)), origin);
        expect(ydoc.getText('t').toString()).toBe('remote more');
        expect(encoded).toEqual([]);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(fake.writes).toHaveLength(0);
    });

    it('local edits around and inside remote transactions are all saved', async () => {
        const map = ydoc.getMap('m');
        map.set('before', 1);
        // An app reacting to a remote change from an observer edits the doc
        // while the remote transaction is still being cleaned up
        ydoc.getText('t').observe((_event, tr) => {
            if (tr.origin === FIREBASE_ORIGINS.UPDATE) ydoc.transact(() => map.set('reaction', 2), 'app');
        });
        ydoc.on('afterAllTransactions', (_doc, trs) => {
            if (trs.length > 1 && !map.has('late')) map.set('late', 3);
        });
        Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote), FIREBASE_ORIGINS.UPDATE);
        map.set('after', 4);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(encoded).not.toContain(FIREBASE_ORIGINS.UPDATE);
        expect(saved().getMap('m').toJSON()).toEqual({ before: 1, reaction: 2, late: 3, after: 4 });
    });

    it('other listeners still receive remote updates, once', () => {
        const seen: unknown[] = [];
        ydoc.on('update', (_update: Uint8Array, origin: unknown) => seen.push(origin));
        Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote), FIREBASE_ORIGINS.SNAPSHOT);
        ydoc.getMap('m').set('k', 1);
        expect(seen).toEqual([FIREBASE_ORIGINS.SNAPSHOT, null]);
    });

    it('detaches from the doc on destroy', async () => {
        Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote), FIREBASE_ORIGINS.UPDATE);
        const destroyed = provider.destroy();
        await vi.runOnlyPendingTimersAsync();
        await destroyed;
        ydoc.getMap('m').set('k', 1);
        expect(encoded).toEqual([]);
    });
});
