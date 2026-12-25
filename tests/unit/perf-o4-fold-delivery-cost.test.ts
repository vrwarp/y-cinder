/**
 * What a new fold costs an online client that already holds all of it.
 *
 * Every client receives every fold through the snapshot listener. To tell
 * whether the fold's delete-set fingerprint deletes anything, the listener
 * built the local delete-set from the whole struct store: O(document) on
 * the main thread per fold, however few deletions the document has (22 ms
 * for 247k structs and 312 deleted ranges, against 0.2 ms for looking
 * those ranges up).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => ({
    /** Whole-store delete-set walks */
    storeWalks: 0,
    /** Local state vectors encoded */
    stateVectors: 0,
    applied: 0,
    listeners: [] as ((snapshot: any) => unknown)[],
}));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        createDeleteSetFromStructStore: (store: any) => {
            probe.storeWalks++;
            return actual.createDeleteSetFromStructStore(store);
        },
        encodeStateVector: (doc: any) => {
            probe.stateVectors++;
            return actual.encodeStateVector(doc);
        },
        applyUpdate: (doc: InstanceType<typeof actual.Doc>, update: Uint8Array, origin?: unknown) => {
            probe.applied++;
            return actual.applyUpdate(doc, update, origin);
        },
    };
});

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    return {
        ...actual,
        doc: () => ({}),
        onSnapshot: (_target: unknown, next: (snapshot: any) => unknown) => {
            probe.listeners.push(next);
            return () => undefined;
        },
    };
});

import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { toBase64 } from 'lib0/buffer';
import { createSnapshotListener, SyncContext } from '../../src/sync';
import { mergeUpdatesWithMeta } from '../../src/merge-core';

let version = 1;

/** Delivers a fold of `updates` to the snapshot listener. */
async function deliverFold(updates: Uint8Array[]): Promise<void> {
    const { stateVector, dsUpdate } = mergeUpdatesWithMeta(updates, { gc: true });
    const data = {
        version: ++version,
        epoch: 0,
        stateVector: toBase64(stateVector),
        snapshotStoragePath: `snapshots/v${version}`,
        deleteSet: Bytes.fromUint8Array(dsUpdate!),
    };
    probe.storeWalks = 0;
    probe.stateVectors = 0;
    probe.applied = 0;
    await probe.listeners[0]({ exists: () => true, data: () => data });
}

describe('fold delivery to a client that holds the fold', () => {
    let writer: Y.Doc;
    let updates: Uint8Array[];
    let reader: Y.Doc;

    beforeEach(() => {
        probe.listeners = [];
        writer = new Y.Doc();
        updates = [];
        writer.on('update', (u: Uint8Array) => { updates.push(u); });
        for (let i = 0; i < 50; i++) {
            writer.getMap('m').set(`k${i % 5}`, i);
            writer.getText('t').insert(0, `${i},`);
        }
        reader = new Y.Doc();
        createSnapshotListener({
            db: {}, storage: {}, path: 'docs/fold-delivery', doc: reader, uid: 'reader',
            maxUpdatesThreshold: 50, isDestroyed: () => false, getEpoch: () => 0,
        } as unknown as SyncContext, version);
    });

    afterEach(() => {
        writer.destroy();
        reader.destroy();
    });

    it('neither walks the struct store nor applies anything', async () => {
        updates.forEach(u => Y.applyUpdate(reader, u));
        await deliverFold(updates);
        expect(probe.storeWalks).toBe(0);
        expect(probe.applied).toBe(0);
    });

    it('does not encode the local state vector', async () => {
        updates.forEach(u => Y.applyUpdate(reader, u));
        await deliverFold(updates);
        expect(probe.stateVectors).toBe(0);
    });

    it('still applies a fold that deletes something the client holds', async () => {
        updates.forEach(u => Y.applyUpdate(reader, u));
        // Part of a run of structs, in the middle of ones already deleted
        writer.getText('t').delete(3, 4);
        writer.getMap('m').delete('k2');

        await deliverFold(updates);

        expect(probe.storeWalks).toBe(0);
        expect(probe.applied).toBe(1);
        expect(reader.getText('t').toString()).toBe(writer.getText('t').toString());
        expect(reader.getMap('m').toJSON()).toEqual(writer.getMap('m').toJSON());

        // Now held: the next fold of the same document is a no-op again
        await deliverFold(updates);
        expect(probe.applied).toBe(0);
    });

    it('keeps a deletion of structs the client does not hold yet', async () => {
        updates.forEach(u => Y.applyUpdate(reader, u));
        writer.getText('t').insert(0, 'late');
        const late = updates[updates.length - 1];
        writer.getText('t').delete(0, 4);

        // The insert is still on its way when the fold arrives (the
        // snapshot itself is quarantined, so only the fingerprint applies)
        const { dsUpdate } = mergeUpdatesWithMeta(updates, { gc: true });
        await probe.listeners[0]({
            exists: () => true,
            data: () => ({ version: ++version, epoch: 0, deleteSet: Bytes.fromUint8Array(dsUpdate!) }),
        });
        Y.applyUpdate(reader, late);

        expect(reader.getText('t').toString()).toBe(writer.getText('t').toString());
    });
});
