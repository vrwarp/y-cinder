/**
 * Reading the delete-set of an update must not materialize its structs.
 *
 * The initial-sync push guard reads the delete-sets of history segments,
 * update documents and the local diff. Y.decodeUpdate builds every struct
 * with its content and keeps them all in one array until it returns, only
 * for that array to be thrown away. decodeDeleteSet walks over the structs
 * instead; these tests pin that Yjs's decoder stays out of the hot path and
 * that the walk agrees with it on every content type and on corrupt input.
 *
 * @file perf-o6-delete-set-reader.test.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls = vi.hoisted(() => ({ decodeUpdate: 0 }));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        decodeUpdate: (update: Uint8Array) => {
            calls.decodeUpdate++;
            return actual.decodeUpdate(update);
        },
    };
});

import * as Y from 'yjs';
import { decodeDeleteSet, deleteSetCoveredByBlobs, withoutServerDeletions } from '../../src/update-metadata';
import { SeededRandom } from './prng';

type DeleteSet = ReturnType<typeof Y.decodeUpdate>['ds'];

const plain = (ds: DeleteSet) =>
    [...ds.clients].map(([client, items]) => [client, items.map(({ clock, len }) => [clock, len])]);

/** A document holding every content type Yjs can write into a V1 update. */
function richDoc(clientID: number, gc: boolean): Y.Doc {
    const doc = new Y.Doc({ gc });
    doc.clientID = clientID;
    const text = doc.getText('text');
    text.insert(0, 'plain ascii, then ünïcödé, 漢字 and an emoji 🙂 ');
    text.format(2, 5, { bold: true, link: { href: 'https://example.com' } });
    text.insertEmbed(3, { image: 'ä.png' });
    text.delete(1, 4);
    const map = doc.getMap('map');
    map.set('any', [1, -70000, 1.5, 1.1, 2 ** 40, BigInt(-9), true, false, null, undefined, 'é', { k: ['v', { n: 1 }] }]);
    map.set('binary', new Uint8Array(300).fill(7));
    map.set('ключ', 'value');
    map.set('subdoc', new Y.Doc({ guid: 'sub', autoLoad: true, meta: { a: 1 } }));
    const nested = new Y.Map();
    map.set('nested', nested);
    nested.set('inner', new Y.Array());
    (nested.get('inner') as Y.Array<unknown>).insert(0, ['x', 2, { deep: 'y' }]);
    const xml = doc.getXmlFragment('xml');
    const element = new Y.XmlElement('para');
    xml.insert(0, [element, new Y.XmlText('text node'), new Y.XmlHook('hook')]);
    element.setAttribute('class', 'c');
    map.set('nested', 'overwritten');
    map.delete('binary');
    return doc;
}

/** Rich updates of several shapes: full, GC'd, mid-life, with gaps, deletion-only. */
function corpus(): Uint8Array[] {
    const blobs: Uint8Array[] = [];
    for (const gc of [true, false]) {
        const doc = richDoc(gc ? 11 : 4_000_000_000, gc);
        const full = Y.encodeStateAsUpdate(doc);
        const incremental: Uint8Array[] = [];
        doc.on('update', (u: Uint8Array) => incremental.push(u));
        for (let i = 0; i < 6; i++) {
            doc.clientID = 500 + (i % 2);
            doc.getText('text').insert(i, `späť ${i}`);
            doc.getText('text').delete(0, 2);
            doc.getMap('map').set('any', i);
        }
        blobs.push(full, ...incremental);
        // Drop one update in between: the merge marks the gap with a Skip
        blobs.push(Y.mergeUpdates(incremental.filter((_, i) => i !== 5)));
        blobs.push(Y.mergeUpdates([full, ...incremental]));
        blobs.push(Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc)));
    }
    blobs.push(Y.encodeStateAsUpdate(new Y.Doc()));
    return blobs;
}

describe('decodeDeleteSet', () => {
    beforeEach(() => { calls.decodeUpdate = 0; });

    it('reads what Y.decodeUpdate reads, for every content type and update shape', () => {
        for (const blob of corpus()) {
            const ds = decodeDeleteSet(blob);
            expect(calls.decodeUpdate, 'the walk must handle every content type itself').toBe(0);
            expect(plain(ds)).toEqual(plain(Y.decodeUpdate(blob).ds));
            calls.decodeUpdate = 0;
        }
    });

    it('accepts and rejects corrupt updates exactly as Y.decodeUpdate does', () => {
        const rng = new SeededRandom(20261225);
        const outcome = (read: () => DeleteSet) => {
            try {
                return JSON.stringify(plain(read()));
            } catch {
                return 'rejected';
            }
        };
        let rejected = 0;
        for (const blob of corpus()) {
            for (let i = 0; i < 80; i++) {
                let corrupt = blob.slice();
                if (i % 4 === 0) {
                    corrupt = corrupt.slice(0, Math.floor(rng.next() * corrupt.length));
                } else if (corrupt.length > 0) {
                    corrupt[Math.floor(rng.next() * corrupt.length)] = Math.floor(rng.next() * 256);
                }
                const expected = outcome(() => Y.decodeUpdate(corrupt).ds);
                expect(outcome(() => decodeDeleteSet(corrupt))).toBe(expected);
                if (expected === 'rejected') rejected++;
            }
        }
        expect(rejected).toBeGreaterThan(200);
    });

    it('keeps the push guard and the push trimming from materializing server blobs', () => {
        const server = richDoc(21, true);
        const blob = Y.encodeStateAsUpdate(server);
        const localDs = Y.createDeleteSetFromStructStore((server as any).store);
        expect(deleteSetCoveredByBlobs(localDs, () => [blob])).toBe(true);

        const serverSV = Y.encodeStateVector(server);
        server.getText('text').insert(0, 'offline');
        const trimmed = withoutServerDeletions(Y.encodeStateAsUpdate(server, serverSV), () => [blob]);
        expect(calls.decodeUpdate).toBe(0);
        expect(Y.decodeUpdate(trimmed).ds.clients.size).toBe(0);
    });
});
