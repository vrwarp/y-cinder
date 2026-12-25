/**
 * extractClockEnds must not build the structs whose clocks it reads.
 *
 * It runs on the main thread for every debounced save, for every pushed
 * diff and for server blobs without stored clocks. Y.parseUpdateMeta
 * constructs each struct on the way: Items, IDs, decoded strings and values,
 * and one whole Y.Doc per subdocument reference. These tests pin that no
 * such object is built, and that the result (and what counts as corrupt)
 * stays exactly what Y.parseUpdateMeta reports.
 *
 * @file perf-o6-clock-ends-reader.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const calls = vi.hoisted(() => ({ parseUpdateMeta: 0 }));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        parseUpdateMeta: (update: Uint8Array) => {
            calls.parseUpdateMeta++;
            return actual.parseUpdateMeta(update);
        },
    };
});

import * as Y from 'yjs';
import { extractClockEnds } from '../../src/update-metadata';
import { SeededRandom } from './prng';

/** Random edits by several clients, saved in slices, some of them dropped. */
function corpus(): Uint8Array[] {
    const rng = new SeededRandom(4242);
    const blobs: Uint8Array[] = [];
    for (let d = 0; d < 6; d++) {
        const doc = new Y.Doc({ gc: d % 2 === 0 });
        const updates: Uint8Array[] = [];
        doc.on('update', (u: Uint8Array) => updates.push(u));
        const text = doc.getText('t');
        const map = doc.getMap('m');
        const array = doc.getArray('a');
        for (let i = 0; i < 80; i++) {
            doc.clientID = [3, 70_000, 4_100_000_000][rng.int(0, 2)];
            switch (rng.int(0, 7)) {
                case 0: text.insert(rng.int(0, text.length), rng.choice(['ascii', 'zwölf', '漢字', '🙂🙃', ''])); break;
                case 1: if (text.length > 2) text.delete(rng.int(0, text.length - 2), 2); break;
                case 2: if (text.length > 2) text.format(0, 2, { bold: rng.int(0, 1) === 1 ? true : null }); break;
                case 3: text.insertEmbed(0, { src: 'ß' }); break;
                case 4: map.set(rng.choice(['k', 'ключ']), rng.choice<unknown>([1, 'v', -1.5, null, [1, { a: 'b' }], new Uint8Array(3)])); break;
                case 5: array.insert(0, [i, `s${i}`, { i }]); break;
                case 6: map.set('sub', new Y.Doc({ guid: `g${i}`, meta: { i } })); break;
                case 7: map.set('xml', new Y.XmlElement('p')); break;
            }
        }
        blobs.push(...updates, Y.encodeStateAsUpdate(doc), Y.mergeUpdates(updates));
        const kept = updates.filter(() => rng.next() < 0.6); // gaps: Skip structs
        blobs.push(Y.mergeUpdates(kept));
        blobs.push(Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc))); // deletions only
    }
    return blobs;
}

describe('extractClockEnds', () => {
    beforeEach(() => {
        calls.parseUpdateMeta = 0;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it('reports what Y.parseUpdateMeta reports, in the same order, without calling it', () => {
        for (const blob of corpus()) {
            const clockEnds = extractClockEnds(blob);
            expect(calls.parseUpdateMeta).toBe(0);
            expect([...clockEnds]).toEqual([...Y.parseUpdateMeta(blob).to]);
            calls.parseUpdateMeta = 0;
        }
    });

    it('treats an update as corrupt exactly when Y.parseUpdateMeta does', () => {
        const rng = new SeededRandom(99);
        let corrupted = 0;
        for (const blob of corpus().filter(b => b.length > 40).slice(0, 60)) {
            for (let i = 0; i < 20; i++) {
                const corrupt = i % 4 === 0 ? blob.slice(0, rng.int(0, blob.length - 1)) : blob.slice();
                if (i % 4 !== 0) corrupt[rng.int(0, corrupt.length - 1)] = rng.int(0, 255);
                let expected: [number, number][] = [];
                try {
                    expected = [...Y.parseUpdateMeta(corrupt).to];
                } catch {
                    corrupted++;
                }
                expect([...extractClockEnds(corrupt)]).toEqual(expected);
            }
        }
        expect(corrupted).toBeGreaterThan(100);
    });

    it('builds no Y.Doc for a subdocument reference', () => {
        const doc = new Y.Doc();
        doc.clientID = 5;
        const map = doc.getMap('m');
        for (let i = 0; i < 10; i++) map.set(`s${i}`, new Y.Doc({ guid: `g${i}` }));
        const update = Y.encodeStateAsUpdate(doc);
        // Every Y.Doc draws a random clientID on construction
        const random = vi.spyOn(globalThis.crypto, 'getRandomValues');
        expect([...extractClockEnds(update)]).toEqual([[5, 10]]);
        expect(random).not.toHaveBeenCalled();
    });
});
