/**
 * Performance regression: on every fold, the snapshot listener checks the
 * fold's delete-set fingerprint against the local document. It must not
 * build the document's whole delete-set for that (a visit to every struct
 * and an allocation per deleted range); `docHoldsFingerprint` looks up only
 * the fingerprint's ranges and must agree with `fingerprintIsRedundant`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rec = vi.hoisted(() => ({
    deleteSetsBuilt: 0,
    applies: 0,
    deliver: null as ((snapshot: unknown) => Promise<void>) | null,
}));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        createDeleteSetFromStructStore: (store: any) => {
            rec.deleteSetsBuilt++;
            return actual.createDeleteSetFromStructStore(store);
        },
        applyUpdate: (doc: any, update: Uint8Array, origin?: unknown) => {
            rec.applies++;
            return actual.applyUpdate(doc, update, origin);
        },
    };
});

vi.mock('@firebase/firestore', () => ({
    Bytes: class { },
    doc: vi.fn(() => ({})),
    onSnapshot: vi.fn((_ref: unknown, next: (snapshot: unknown) => Promise<void>) => {
        rec.deliver = next;
        return () => undefined;
    }),
}));
vi.mock('@firebase/storage', () => ({}));

import * as Y from 'yjs';
import { toBase64 } from 'lib0/buffer';
import { createSnapshotListener, type SyncContext } from '../../src/sync';
import { docHoldsFingerprint, fingerprintIsRedundant } from '../../src/sync-helpers';
import { mergeUpdatesWithMeta } from '../../src/merge-core';
import { SeededRandom } from './prng';

/** Fingerprint of `doc`, as a fold writes it. */
const fingerprintOf = (doc: Y.Doc) => mergeUpdatesWithMeta([Y.encodeStateAsUpdate(doc)], { gc: true }).dsUpdate;

const replica = (doc: Y.Doc) => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    return copy;
};

beforeEach(() => {
    rec.deleteSetsBuilt = 0;
    rec.applies = 0;
});

describe('fingerprint check against the struct store', () => {
    it('the snapshot listener skips a held fingerprint without building the local delete-set', async () => {
        const server = new Y.Doc();
        for (let i = 0; i < 50; i++) server.getMap('m').set(`k${i % 5}`, i);
        const local = replica(server);
        const fingerprint = fingerprintOf(server);
        createSnapshotListener({ doc: local, path: 'docs/d', isDestroyed: () => false } as unknown as SyncContext);
        const fold = (version: number, of: Y.Doc, deleteSet: Uint8Array) => rec.deliver!({
            exists: () => true,
            data: () => ({
                version,
                stateVector: toBase64(Y.encodeStateVector(of)),
                deleteSet: { toUint8Array: () => deleteSet },
            }),
        });
        rec.deleteSetsBuilt = 0;
        rec.applies = 0;

        await fold(1, server, fingerprint);
        expect(rec.applies).toBe(0);
        expect(rec.deleteSetsBuilt).toBe(0);

        // A deletion the local doc missed is still applied
        server.getMap('m').delete('k0');
        const deleted = fingerprintOf(server);
        rec.applies = 0;
        await fold(2, server, deleted);
        expect(rec.applies).toBe(1);
        expect(local.getMap('m').has('k0')).toBe(false);
    });

    it('agrees with fingerprintIsRedundant on random documents', () => {
        const verdicts = { held: 0, missing: 0 };
        for (let seed = 1; seed <= 60; seed++) {
            const rng = new SeededRandom(seed * 7919);
            const random = () => rng.next();
            const server = new Y.Doc();
            server.clientID = seed;
            const text = server.getText('t');
            const edit = () => {
                if (text.length > 4 && random() < 0.45) {
                    text.delete(Math.floor(random() * (text.length - 3)), 1 + Math.floor(random() * 3));
                } else {
                    text.insert(Math.floor(random() * (text.length + 1)), 'abc'.slice(0, 1 + Math.floor(random() * 3)));
                }
            };
            for (let i = 0; i < 30; i++) edit();
            const local = replica(server);
            const held = fingerprintOf(server);
            for (let i = 0; i < 1 + Math.floor(random() * 4); i++) edit();
            const newer = fingerprintOf(server);
            const structs = Y.encodeStateAsUpdate(server);

            for (const update of [held, newer, structs, new Uint8Array([255, 255])]) {
                const expected = fingerprintIsRedundant(update, Y.createDeleteSetFromStructStore(local.store));
                expect(docHoldsFingerprint(update, local)).toBe(expected);
                verdicts[expected ? 'held' : 'missing']++;
            }
            expect(docHoldsFingerprint(held, local)).toBe(true);
            // Ranges of a client the doc has never seen, or past its clock
            if (Y.decodeUpdate(held).ds.clients.size > 0) {
                expect(docHoldsFingerprint(held, new Y.Doc())).toBe(false);
            }
        }
        expect(verdicts.held).toBeGreaterThan(50);
        expect(verdicts.missing).toBeGreaterThan(50);
    });
});
