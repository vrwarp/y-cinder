/**
 * A squash's peak memory: the clone (an object graph as large as the live
 * document) and the payloads downloaded for the coverage checks are garbage
 * once the new snapshot is encoded, and the encoded snapshot once it is
 * uploaded. None may stay reachable from squashDocument's frame across the
 * upload and the commit, which take seconds on a slow link.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

vi.mock('@firebase/firestore', async (original: () => Promise<any>) =>
    (await import('./perf-o13-firebase-fake')).firestoreFake(await original()));
vi.mock('@firebase/storage', async (original: () => Promise<any>) =>
    (await import('./perf-o13-firebase-fake')).storageFake(await original()));
const uploads = vi.hoisted(() => ({ raw: [] as WeakRef<Uint8Array>[] }));
vi.mock('../../src/storage-blobs', async (original: () => Promise<any>) => {
    const { server } = await import('./perf-o13-firebase-fake');
    return {
        ...(await original()),
        uploadBlob: async (_storage: unknown, path: string, blob: Uint8Array) => {
            uploads.raw.push(new WeakRef(blob));
            await server.during?.(`upload ${path}`);
            server.blobs.set(path, blob.slice());
        },
    };
});

import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { squashDocument } from '../../src/squash';
import { MAIN, seedSnapshot, server, squashContext } from './perf-o13-firebase-fake';

setFlagsFromString('--expose-gc');
const gc: () => void = runInNewContext('gc');

async function collectGarbage(): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
        gc();
    }
}

describe('squashDocument memory', () => {
    const destroyed: WeakRef<Y.Doc>[] = [];
    const destroy = Y.Doc.prototype.destroy;
    const toUint8Array = Bytes.prototype.toUint8Array;

    beforeEach(() => {
        server.reset();
        uploads.raw = [];
        destroyed.length = 0;
        Y.Doc.prototype.destroy = function (this: Y.Doc) {
            destroyed.push(new WeakRef(this));
            destroy.call(this);
        };
    });
    afterEach(() => {
        Y.Doc.prototype.destroy = destroy;
        Bytes.prototype.toUint8Array = toUint8Array;
    });

    it('releases the clone, the checked payloads and the encoded snapshot as soon as each was used', async () => {
        const live = new Y.Doc();
        for (let i = 0; i < 200; i++) live.getMap('m').set(`k${i % 50}`, 'v'.repeat(100));
        seedSnapshot(live, 3, Bytes.fromUint8Array);

        // A storage-backed update the live doc already holds
        const before = Y.encodeStateVector(live);
        live.getMap('m').set('late', 'x'.repeat(5000));
        const update = Y.encodeStateAsUpdate(live, before);
        server.blobs.set('update-blob', update);
        server.docs.set(`${MAIN}/updates/u1`, {
            updateStoragePath: 'update-blob',
            clientIDs: [live.clientID],
            clientClocks: [Y.getState(live.store, live.clientID)],
        });

        // Patched by hand: a vi.spyOn would itself retain what it returned
        const payloads: WeakRef<object>[] = [];
        Bytes.prototype.toUint8Array = function (this: Bytes) {
            const copy = toUint8Array.call(this);
            payloads.push(new WeakRef(copy));
            return copy;
        };

        const alive: Record<string, number> = {};
        const count = (refs: WeakRef<object>[]) => refs.filter(r => r.deref() !== undefined).length;
        server.during = async (call) => {
            if (call.startsWith('upload ')) {
                await collectGarbage();
                alive.clonesDuringUpload = count(destroyed);
                alive.payloadsDuringUpload = count(payloads);
            }
            if (call === 'tx get metadata/lock_compaction' && uploads.raw.length > 0) {
                await collectGarbage();
                alive.snapshotDuringCommit ??= count(uploads.raw);
            }
        };

        const result = await squashDocument(squashContext(live));

        expect(result).toEqual({ success: true, epoch: 1 });
        expect(destroyed).toHaveLength(1);
        expect(payloads.length).toBeGreaterThan(0);
        expect(uploads.raw).toHaveLength(1);
        expect(alive).toEqual({ clonesDuringUpload: 0, payloadsDuringUpload: 0, snapshotDuringCommit: 0 });
    });
});
