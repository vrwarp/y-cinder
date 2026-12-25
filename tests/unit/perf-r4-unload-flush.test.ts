/**
 * Closing the page while a save awaits its acknowledgement must hand the
 * updates typed since to the SDK at once: chained behind the
 * acknowledgement they are lost with the page. If the user stays, nothing
 * may be saved twice, dropped, or left out of destroy()'s wait.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

type Write = { data: Record<string, any>; ack: () => void; fail: () => void };

const fake = vi.hoisted(() => ({
    writes: [] as Write[],
    finishUpload: null as null | (() => void),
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
        addDoc: (_ref: unknown, data: Record<string, any>) => new Promise((resolve, reject) => {
            fake.writes.push({ data, ack: () => resolve({ id: 'u' }), fail: () => reject(new Error('rejected')) });
        }),
        onSnapshot: () => () => {},
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    getStorage: vi.fn(() => ({})),
    ref: () => ({}),
    getMetadata: async () => ({}),
    uploadBytes: () => new Promise<void>(resolve => { fake.finishUpload = resolve; }),
}));

import { FireProvider } from '../../src/provider';
import { DEFAULTS } from '../../src/types';

const settle = () => vi.advanceTimersByTimeAsync(0);
const saved = (writes: Write[]) => {
    const doc = new Y.Doc();
    writes.forEach(w => Y.applyUpdate(doc, w.data.update.toUint8Array()));
    return doc.getText('t').toString();
};

describe('beforeunload during a save', () => {
    let provider: FireProvider;
    let text: Y.Text;
    const unload = () => (provider as any).handleBeforeUnload();

    beforeEach(async () => {
        vi.useFakeTimers();
        fake.writes.length = 0;
        fake.finishUpload = null;
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const ydoc = new Y.Doc();
        text = ydoc.getText('t');
        provider = new FireProvider({
            firebaseApp: {} as any, ydoc, path: 'docs/unload-flush', maxWaitTime: 50, cachedClockOffset: 0,
        });
        await settle();
        expect(provider.synced).toBe(true);
    });

    afterEach(async () => {
        const destroyed = provider.destroy();
        await vi.runOnlyPendingTimersAsync();
        await destroyed;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const editDuringSave = async () => {
        text.insert(0, 'first');
        await vi.advanceTimersByTimeAsync(50);
        expect(fake.writes).toHaveLength(1);
        text.insert(5, ' second');
        unload();
    };

    it('writes newer updates without waiting for the acknowledgement', async () => {
        await editDuringSave();
        expect(fake.writes).toHaveLength(2);
        expect(saved(fake.writes)).toBe('first second');
    });

    it('keeps one save at a time, and saves everything once, if the user stays', async () => {
        await editDuringSave();
        text.insert(text.length, ' third');
        fake.writes[0].ack();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fake.writes).toHaveLength(2);

        fake.writes[1].ack();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fake.writes).toHaveLength(3);
        expect(saved(fake.writes)).toBe('first second third');
    });

    it('retries whichever of the two writes is rejected', async () => {
        await editDuringSave();
        fake.writes[0].fail();
        await vi.advanceTimersByTimeAsync(1_000);
        fake.writes[1].ack();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fake.writes).toHaveLength(3);
        expect(saved(fake.writes.slice(1))).toBe('first second');
    });

    it('does not write ahead of a save that is still uploading', async () => {
        text.insert(0, 'x'.repeat(DEFAULTS.INLINE_UPDATE_LIMIT + 1));
        await vi.advanceTimersByTimeAsync(50);
        // Compressing the blob takes real time
        await vi.waitFor(() => expect(fake.finishUpload).not.toBeNull());
        text.insert(0, 'newer');
        unload();
        await settle();
        expect(fake.writes).toHaveLength(0);

        fake.finishUpload!();
        await settle();
        expect(fake.writes).toHaveLength(1);
        expect(fake.writes[0].data.updateStoragePath).toBeDefined();
        fake.writes[0].ack();
        await settle();
        expect(fake.writes).toHaveLength(2);
    });
});
