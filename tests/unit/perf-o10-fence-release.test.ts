/**
 * An epoch-fenced provider holds on to nothing it can no longer use.
 *
 * After a squash (its own, or one it learns of) a provider never saves
 * again, but it stays alive until the application destroys it. It kept
 * handling local updates: every later edit was buffered for a save that
 * the fence blocks, so the buffer grew for as long as the document was
 * edited, and each edit restarted the debounce timer.
 *
 * Firestore is faked at the SDK boundary; initial sync and the squash
 * transaction are stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    mainDocListener: null as null | ((snapshot: any) => unknown),
    addDoc: null as any,
}));

vi.mock('@firebase/firestore', () => {
    const refPath = (parts: any[]) =>
        parts.map(p => (typeof p === 'string' ? p : p?.path)).filter(Boolean).join('/');
    fake.addDoc = vi.fn(async () => ({ id: 'added' }));
    return {
        getFirestore: vi.fn(() => ({})),
        collection: vi.fn((_db: unknown, ...parts: any[]) => ({ path: refPath(parts) })),
        doc: vi.fn((_db: unknown, ...parts: any[]) => ({ path: refPath(parts), main: true })),
        query: vi.fn((ref: any) => ref),
        orderBy: vi.fn(() => ({})),
        serverTimestamp: vi.fn(() => ({})),
        addDoc: fake.addDoc,
        getDocFromServer: vi.fn(async () => ({ exists: () => false })),
        Bytes: { fromUint8Array: (bytes: Uint8Array) => ({ toUint8Array: () => bytes }) },
        onSnapshot: vi.fn((target: any, next: (s: any) => unknown) => {
            if (target.main) fake.mainDocListener = next;
            return () => undefined;
        }),
    };
});

vi.mock('@firebase/storage', () => ({
    getStorage: vi.fn(() => ({})),
    ref: vi.fn((_s: unknown, path: string) => path),
    deleteObject: vi.fn(async () => undefined),
}));

vi.mock('../../src/sync', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/sync')>();
    return {
        ...actual,
        performInitialSync: vi.fn(async () => ({
            success: true,
            updatesApplied: 0,
            localUpdatesPushed: false,
            lastSyncedDoc: null,
            syncedUpdateCount: 0,
            lastHistoryDoc: null,
            snapshotVersion: null,
            epoch: 0,
        })),
    };
});

vi.mock('../../src/compaction', () => ({
    compact: vi.fn(async () => ({ success: true, type: 'none', updatesCompacted: 0, historySegmentsMerged: 0 })),
}));

vi.mock('../../src/squash', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/squash')>();
    return { ...actual, squashDocument: vi.fn(async () => ({ success: true, epoch: 1 })) };
});

import { deleteObject } from '@firebase/storage';
import { getDocFromServer } from '@firebase/firestore';
import { FireProvider } from '../../src/provider';
import { compact as tieredCompaction } from '../../src/compaction';

describe('epoch-fenced provider', () => {
    let provider: FireProvider;
    let ydoc: Y.Doc;

    /** Buffered update bytes, and whether a save is scheduled. */
    const held = () => ({
        updates: (provider as any)._pendingUpdates.length,
        timer: (provider as any)._debounceTimerId !== null,
    });

    const edit = (n: number) => {
        for (let i = 0; i < n; i++) ydoc.getMap('data').set(`k${i}`, i);
    };

    beforeEach(async () => {
        ydoc = new Y.Doc();
        provider = new FireProvider({
            firebaseApp: {} as any,
            ydoc,
            path: 'docs/fenced',
            cachedClockOffset: 0,
            maxWaitTime: 60_000,
        } as any);
        await vi.waitFor(() => expect(provider.synced).toBe(true));
        fake.addDoc.mockClear();
    });

    afterEach(async () => {
        await provider.destroy();
        ydoc.destroy();
    });

    /** Someone else squashed the document into epoch 1. */
    const squashedElsewhere = () => fake.mainDocListener!({
        exists: () => true,
        data: () => ({ epoch: 1, version: 7, origin: 'another-client' }),
    });

    it('releases the buffer and stops buffering when another client squashed', () => {
        const localStates: Uint8Array[] = [];
        provider.on('epoch-changed', ({ localState }: any) => localStates.push(localState));
        edit(3);
        expect(held()).toEqual({ updates: 3, timer: true });

        squashedElsewhere();
        expect(held()).toEqual({ updates: 0, timer: false });
        // The unsaved edits reach the application with the event
        const rebuilt = new Y.Doc();
        Y.applyUpdate(rebuilt, localStates[0]);
        expect(rebuilt.getMap('data').toJSON()).toEqual({ k0: 0, k1: 1, k2: 2 });
        rebuilt.destroy();

        edit(100);
        expect(held()).toEqual({ updates: 0, timer: false });
    });

    it('stops buffering after its own squash, and saves nothing on destroy', async () => {
        expect((await provider.squash()).success).toBe(true);
        edit(100);
        expect(held()).toEqual({ updates: 0, timer: false });
        await provider.destroy();
        expect(fake.addDoc).not.toHaveBeenCalled();
    });

    it('drops the merged payloads of deferred blobs once it squashed, and still reclaims the blobs', async () => {
        vi.mocked(tieredCompaction).mockImplementationOnce(async (ctx) => {
            ctx.deferredUpdateBlobs!.push({ path: 'large/1.bin', pointer: {} as any, payload: new Uint8Array(1000) });
            return { success: true, type: 'history', updatesCompacted: 1, historySegmentsMerged: 0 };
        });
        await provider.compact();
        const deferred = (provider as any)._deferredUpdateBlobs;
        expect(deferred[0].payload.byteLength).toBe(1000);

        expect((await provider.squash()).success).toBe(true);
        expect(deferred).toEqual([{ path: 'large/1.bin' }]);

        await provider.destroy();
        expect(deleteObject).toHaveBeenCalledWith('large/1.bin');
        // Without a payload there is nothing to restore, so nothing to check
        expect(getDocFromServer).not.toHaveBeenCalled();
    });

    it('encodes the document only for an event with a listener', async () => {
        edit(3);
        const encodes = vi.spyOn(ydoc.store.clients, 'forEach');
        squashedElsewhere();
        expect((provider as any)._epochFenced).toBe(true);
        expect(encodes).not.toHaveBeenCalled();
    });

    it('encodes nothing after its own squash without a listener', async () => {
        const encode = vi.spyOn(provider as any, '_encodeLocalState');
        expect((await provider.squash()).success).toBe(true);
        expect(encode).not.toHaveBeenCalled();
    });

    it('still encodes once per listened event', async () => {
        edit(2);
        const encode = vi.spyOn(provider as any, '_encodeLocalState');
        const onSquashed = vi.fn();
        provider.on('squashed', onSquashed);
        expect((await provider.squash()).success).toBe(true);
        expect(encode).toHaveBeenCalledTimes(1);
        const { epoch, localState } = onSquashed.mock.calls[0][0];
        expect(epoch).toBe(1);
        const rebuilt = new Y.Doc();
        Y.applyUpdate(rebuilt, localState);
        expect(rebuilt.getMap('data').toJSON()).toEqual({ k0: 0, k1: 1 });
        rebuilt.destroy();
    });
});
