/**
 * No save can take the update buffer while another is in flight, and
 * offline that one stays unacknowledged until the connection returns. The
 * buffer must not hold one array per keystroke meanwhile, and merging it on
 * the way must not mix entries initial sync's push covered with later ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

type Write = { data: Record<string, any>; ack: () => void };

const fake = vi.hoisted(() => ({
    /** Every addDoc call, in order. */
    writes: [] as Write[],
    /** Leave writes unacknowledged, as offline. */
    offline: false,
    /** Runs whenever the main document is read. */
    onMainRead: null as null | (() => void),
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
        getDoc: async () => {
            fake.onMainRead?.();
            return { exists: () => false, data: () => undefined, metadata: { fromCache: false } };
        },
        addDoc: (_ref: unknown, data: Record<string, any>) => new Promise(resolve => {
            const ack = () => resolve({ id: 'u' });
            fake.writes.push({ data, ack });
            if (!fake.offline) ack();
        }),
        onSnapshot: () => () => {},
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    getStorage: vi.fn(() => ({})),
}));

import { FireProvider } from '../../src/provider';
import { UPDATE_MERGE_GROUP } from '../../src/update-buffer';

function type(text: Y.Text, characters: number): void {
    for (let i = 0; i < characters; i++) {
        text.insert(text.length, String.fromCharCode(97 + (i % 26)));
    }
}

/** The document the given writes rebuild. */
function rebuild(writes: Write[]): Y.Doc {
    const doc = new Y.Doc();
    for (const { data } of writes) Y.applyUpdate(doc, data.update.toUint8Array());
    return doc;
}

describe('update buffer while no save can take it', () => {
    let provider: FireProvider;
    let ydoc: Y.Doc;
    let text: Y.Text;
    const buffered = () => (provider as any)._pendingUpdates as Uint8Array[];

    beforeEach(() => {
        vi.useFakeTimers();
        fake.writes.length = 0;
        fake.offline = false;
        fake.onMainRead = null;
        vi.spyOn(console, 'log').mockImplementation(() => {});
        ydoc = new Y.Doc();
        text = ydoc.getText('t');
    });

    const create = () => {
        provider = new FireProvider({
            firebaseApp: {} as any, ydoc, path: 'docs/offline-buffer', maxWaitTime: 50, cachedClockOffset: 0,
        });
    };

    afterEach(async () => {
        fake.offline = false;
        fake.writes.forEach(w => w.ack());
        const destroyed = provider.destroy();
        await vi.runOnlyPendingTimersAsync();
        await destroyed;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('stays small during a long offline session, and is saved whole', async () => {
        create();
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.synced).toBe(true);

        fake.offline = true;
        text.insert(0, 'first ');
        await vi.advanceTimersByTimeAsync(50);
        expect(fake.writes).toHaveLength(1);

        const edits = 20 * UPDATE_MERGE_GROUP + 5;
        type(text, edits);
        await vi.advanceTimersByTimeAsync(1_000);

        expect(fake.writes).toHaveLength(1);
        expect(buffered()).toHaveLength(20 + 5);

        // Back online: one save carries everything typed meanwhile
        fake.offline = false;
        fake.writes[0].ack();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fake.writes).toHaveLength(2);
        expect(buffered()).toHaveLength(0);
        const server = rebuild(fake.writes);
        expect(server.getText('t').toString()).toBe(text.toString());
        expect((server.store as any).pendingStructs).toBeNull();
    });

    it('never merges updates the initial-sync push covers with later ones', async () => {
        fake.offline = true;
        // The capture falls between two merges, with a partial group on
        // each side of it
        const before = UPDATE_MERGE_GROUP - 10;
        const after = 2 * UPDATE_MERGE_GROUP + 10;
        fake.onMainRead = () => type(text, before);
        create();
        await vi.advanceTimersByTimeAsync(0);
        // The sync push is out, unacknowledged
        expect(fake.writes).toHaveLength(1);
        const pushed = text.toString();
        expect(rebuild(fake.writes).getText('t').toString()).toBe(pushed);
        type(text, after);

        fake.offline = false;
        fake.writes[0].ack();
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.synced).toBe(true);
        // What the push covered is retired; what followed is still queued
        expect(buffered()).toHaveLength(2 + 10);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(fake.writes).toHaveLength(2);
        const [{ from }] = [Y.parseUpdateMeta(fake.writes[1].data.update.toUint8Array())];
        expect(from.get(ydoc.clientID)).toBe(pushed.length);
        expect(rebuild(fake.writes).getText('t').toString()).toBe(text.toString());
    });

    it('keeps the updates when they cannot be merged', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        create();
        await vi.advanceTimersByTimeAsync(0);
        const malformed = new Uint8Array([1, 2, 3]);
        for (let i = 0; i < UPDATE_MERGE_GROUP; i++) {
            expect(() => (provider as any).handleUpdate(malformed, null)).not.toThrow();
        }
        expect(buffered()).toHaveLength(UPDATE_MERGE_GROUP);
        (provider as any)._pendingUpdates = [];
    });
});
