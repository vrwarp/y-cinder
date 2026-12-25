/**
 * A write resolves only once the server acknowledges it, which offline
 * takes until the connection returns. Meanwhile a save must keep its merged
 * update (to put it back if the write is rejected), but not also the
 * buffered updates it was merged from.
 */
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    /** Acknowledges a write; no payload is kept. */
    acks: [] as (() => void)[],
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
        addDoc: () => new Promise(resolve => {
            fake.acks.push(() => resolve({ id: 'u' }));
        }),
        onSnapshot: () => () => {},
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    getStorage: vi.fn(() => ({})),
}));

import { FireProvider } from '../../src/provider';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
const macrotask = () => new Promise(resolve => setTimeout(resolve, 0));

describe('an unacknowledged save', () => {
    let provider: FireProvider;

    afterEach(async () => {
        fake.acks.forEach(ack => ack());
        await provider.destroy();
    });

    it('releases the updates it merged', async () => {
        const ydoc = new Y.Doc();
        provider = new FireProvider({
            firebaseApp: {} as any, ydoc, path: 'docs/batch-retention', maxWaitTime: 5, cachedClockOffset: 0,
        });
        await new Promise<void>(resolve => provider.on('sync', () => resolve()));

        // Local persistence hydrates the doc, and the user types
        const persisted = new Y.Doc();
        for (let i = 0; i < 500; i++) persisted.getMap('m').set(`k${i}`, `value ${i}`);
        Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(persisted), 'local-persistence');
        ydoc.getText('t').insert(0, 'typed');
        const entries = ((provider as any)._pendingUpdates as Uint8Array[]).map(u => new WeakRef(u));
        expect(entries).toHaveLength(2);

        await vi.waitFor(() => expect(fake.acks).toHaveLength(1));
        expect((provider as any)._inflightSave).not.toBeNull();

        await macrotask();
        gc();
        expect(entries.filter(entry => entry.deref() !== undefined)).toHaveLength(0);
    });
});
