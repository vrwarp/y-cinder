/**
 * Performance regression: the initial-sync push guard must not decode the
 * update and history blobs a second time.
 *
 * `buildServerCoverage` fully decodes every pending update and history
 * blob for its clock ranges. The push guard (`deleteSetCoveredByBlobs`,
 * `withoutServerDeletions`) then needs only their delete-sets, but used to
 * get the raw blobs and materialized all their structs again.
 *
 * Counter: structs returned by Y.decodeUpdate. No wall clock.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const probe = vi.hoisted(() => ({ structs: 0 }));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        decodeUpdate: (update: Uint8Array) => {
            const decoded = actual.decodeUpdate(update);
            probe.structs += decoded.structs.length;
            return decoded;
        },
    };
});

import * as Y from 'yjs';
import { buildServerCoverage, collectServerBlobs, PendingUpdate } from '../../src/sync-helpers';
import { deleteSetCoveredByBlobs, withoutServerDeletions } from '../../src/update-metadata';

/** Edits of one author: a merged segment, then single update documents. */
const fixture = () => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const updates: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => updates.push(u));
    const map = doc.getMap('m');
    for (let i = 0; i < 60; i++) map.set(`k${i % 7}`, i); // overwrites delete
    const inserted = updates.length;
    doc.getArray('a').push(['insert only']);
    const items: PendingUpdate[] = [
        { type: 'history', priority: 2, data: { segment: Y.mergeUpdates(updates.slice(0, 40)) } },
        ...updates.slice(40).map((update): PendingUpdate => ({ type: 'update', priority: 3, data: { update } })),
    ];
    return { doc, items, insertOnly: items.length - 1, updates: inserted + 1 };
};

const localDs = (doc: Y.Doc) => Y.createDeleteSetFromStructStore(doc.store);

beforeEach(() => {
    probe.structs = 0;
});

describe('push guard after buildServerCoverage', () => {
    it('proves delete-set coverage without decoding any struct again', () => {
        const { doc, items } = fixture();
        expect(buildServerCoverage(new Map(), items).get(1)).toBe(Y.getState(doc.store, 1));
        expect(probe.structs).toBeGreaterThanOrEqual(60);

        probe.structs = 0;
        expect(deleteSetCoveredByBlobs(localDs(doc), () => collectServerBlobs(items))).toBe(true);
        expect(probe.structs).toBe(0);
    });

    it('still detects a deletion no server blob carries', () => {
        const { doc, items } = fixture();
        buildServerCoverage(new Map(), items);
        doc.getMap('m').delete('k0');

        expect(deleteSetCoveredByBlobs(localDs(doc), () => collectServerBlobs(items))).toBe(false);
    });

    it('strips the same deletions from a push as the raw blobs do', () => {
        const { doc, items } = fixture();
        const raw = collectServerBlobs(items);
        const coverage = buildServerCoverage(new Map(), items);
        doc.getMap('m').set('k1', 'offline edit');
        const serverSV = new Y.Doc();
        for (const blob of raw) Y.applyUpdate(serverSV, blob);
        expect(coverage.get(1)).toBe(Y.getState(serverSV.store, 1));
        const diff = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(serverSV));

        const trimmed = withoutServerDeletions(diff, () => collectServerBlobs(items));

        expect(trimmed).toEqual(withoutServerDeletions(diff, () => raw));
        expect(trimmed.byteLength).toBeLessThan(diff.byteLength);
    });

    it('leaves out a decoded blob without deletions and keeps what was never decoded', () => {
        const { items, insertOnly } = fixture();
        const fingerprint: PendingUpdate =
            { type: 'update', priority: 2, fingerprint: true, data: { update: new Uint8Array([0, 0]) } };
        const content = new Uint8Array([1, 2, 3]);
        const snapshot: PendingUpdate = { type: 'snapshot', priority: 1, data: { content } };
        const all = [items[insertOnly], fingerprint, snapshot];
        buildServerCoverage(new Map(), all);

        expect(collectServerBlobs(all)).toEqual([fingerprint.data.update, content]);
    });
});
