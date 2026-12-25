import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';
import { decodeRunsAndDeletions } from '../../src/update-metadata';

/** Deterministic generator, so a failure reproduces */
function random(seed: number) {
    return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
}

/** Updates of three clients editing, deleting and syncing with each other */
function history(seed: number): Uint8Array[] {
    const next = random(seed);
    const docs = [1, 2, 3].map(id => Object.assign(new Y.Doc(), { clientID: id }));
    const updates: Uint8Array[] = [];
    docs.forEach(doc => doc.on('update', (u: Uint8Array) => updates.push(u)));
    for (let step = 0; step < 30; step++) {
        const doc = docs[Math.floor(next() * 3)];
        const text = doc.getText('t');
        if (text.length === 0 || next() < 0.6) text.insert(Math.floor(next() * (text.length + 1)), 'abc');
        else if (next() < 0.7) text.delete(Math.floor(next() * text.length), 1);
        else Y.applyUpdate(doc, Y.encodeStateAsUpdate(docs[Math.floor(next() * 3)]));
    }
    return updates;
}

/** The clocks covered by a list of ranges, as a sorted list */
function clocks(ranges: [number, number, number][]): string[] {
    const set = new Set<string>();
    for (const [client, from, to] of ranges) {
        for (let clock = from; clock < to; clock++) set.add(`${client}:${clock}`);
    }
    return [...set].sort();
}

describe('decodeRunsAndDeletions', () => {
    it('reports the clocks and deletions Y.decodeUpdate does, gaps included', () => {
        for (let seed = 1; seed <= 100; seed++) {
            const next = random(seed + 1000);
            const update = Y.mergeUpdates(history(seed).filter(() => next() < 0.5));
            const runs: [number, number, number][] = [];
            const ds = decodeRunsAndDeletions(update, (...run) => runs.push(run));

            const decoded = Y.decodeUpdate(update);
            const expected = decoded.structs
                .filter(s => !(s instanceof Y.Skip))
                .map(s => [s.id.client, s.id.clock, s.id.clock + s.length] as [number, number, number]);
            expect(clocks(runs)).toEqual(clocks(expected));
            expect(ds.clients).toEqual(decoded.ds.clients);
        }
    });

    it('reports nothing for an update that does not parse whole', () => {
        const update = history(1)[0];
        const onRun = vi.fn();

        expect(() => decodeRunsAndDeletions(update.subarray(0, update.length - 1), onRun)).toThrow();
        expect(onRun).not.toHaveBeenCalled();
    });
});
