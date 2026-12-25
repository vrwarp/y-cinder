/**
 * Round trips a squash waits for: independent requests are in flight
 * together. The squash holds the document's lock, and its client keeps
 * saving into the epoch being replaced, until the last one is answered.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@firebase/firestore', async (original: () => Promise<any>) =>
    (await import('./perf-o13-firebase-fake')).firestoreFake(await original()));
vi.mock('@firebase/storage', async (original: () => Promise<any>) =>
    (await import('./perf-o13-firebase-fake')).storageFake(await original()));

import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { squashDocument } from '../../src/squash';
import { MAIN, seedSnapshot, server, squashContext } from './perf-o13-firebase-fake';

/** Whether every one of `calls` was issued before any of them was answered. */
function overlap(calls: string[]): boolean {
    const issued = calls.map(c => server.log.indexOf(`+${c}`));
    const answered = calls.map(c => server.log.indexOf(`-${c}`));
    expect([...issued, ...answered]).not.toContain(-1);
    return Math.max(...issued) < Math.min(...answered);
}

describe('squashDocument round trips', () => {
    let live: Y.Doc;

    beforeEach(() => {
        server.reset();
        live = new Y.Doc();
        live.getMap('m').set('key', 'value');
        seedSnapshot(live, 3, Bytes.fromUint8Array);
    });

    it('deletes the blobs it replaced in parallel', async () => {
        const main = server.docs.get(MAIN)!;
        const { deleteSet, ...rest } = main;
        server.blobs.set('ds-old', deleteSet.toUint8Array());
        server.blobs.set('tail-old', new Uint8Array([1]));
        server.blobs.set('orphan', new Uint8Array([1]));
        server.docs.set(MAIN, {
            ...rest,
            deleteSetStoragePath: 'ds-old',
            foldTailStoragePath: 'tail-old',
            snapshotBlobPaths: ['snap-old', 'ds-old', 'orphan'],
        });

        expect(await squashDocument(squashContext(live))).toEqual({ success: true, epoch: 1 });

        expect([...server.blobs.keys()]).toEqual([server.docs.get(MAIN)!.snapshotStoragePath]);
        expect(overlap(['snap-old', 'ds-old', 'tail-old', 'orphan'].map(p => `delete ${p}`))).toBe(true);
    });

    it('reads updates, history and the main document in parallel', async () => {
        expect(await squashDocument(squashContext(live))).toEqual({ success: true, epoch: 1 });

        expect(overlap(['query updates', 'query history', 'get main'])).toBe(true);
    });

    it('verifies the lock and the main document in parallel before committing', async () => {
        const upload = () => server.log.findIndex(entry => entry.startsWith('-upload '));

        expect(await squashDocument(squashContext(live))).toEqual({ success: true, epoch: 1 });

        // Only the commit transaction, not the one that acquired the lock
        const afterUpload = server.log.slice(upload() + 1);
        expect(afterUpload.slice(0, 2).sort()).toEqual(['+tx get main', '+tx get metadata/lock_compaction']);
    });

    it('starts no commit transaction once the live doc changed during the upload', async () => {
        server.during = (call) => {
            if (call.startsWith('upload ')) live.getMap('m').set('key', 'edited');
        };

        expect(await squashDocument(squashContext(live))).toEqual({ success: false, skippedReason: 'local-changed' });

        expect(server.log).not.toContain('+tx get main');
        expect([...server.blobs.keys()]).toEqual(['snap-old']);
        expect([...server.docs.keys()]).toEqual([MAIN]); // lock released
    });

    it('commits nothing when the live doc changes during the commit transaction', async () => {
        server.during = (call) => {
            if (call === 'tx get main') live.getMap('m').set('key', 'edited');
        };

        expect(await squashDocument(squashContext(live))).toEqual({ success: false, skippedReason: 'local-changed' });

        expect(server.docs.get(MAIN)!.version).toBe(3);
        expect([...server.blobs.keys()]).toEqual(['snap-old']);
    });
});
