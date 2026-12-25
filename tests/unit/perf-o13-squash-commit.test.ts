/**
 * What a squash leaves in Cloud Storage when its commit does not simply
 * succeed: a commit whose ack was lost still replaced the previous
 * epoch's blobs, and a commit that was refused leaves its own snapshot
 * unreferenced. Both are O(document) and billed until deleted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@firebase/firestore', async (original: () => Promise<any>) =>
    (await import('./perf-o13-firebase-fake')).firestoreFake(await original()));
vi.mock('@firebase/storage', async (original: () => Promise<any>) =>
    (await import('./perf-o13-firebase-fake')).storageFake(await original()));

import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { squashDocument } from '../../src/squash';
import { LOCK, MAIN, seedSnapshot, server, squashContext } from './perf-o13-firebase-fake';

const unavailable = () => Object.assign(new Error('connection lost'), { code: 'unavailable' });

describe('squashDocument commit outcomes', () => {
    let live: Y.Doc;

    beforeEach(() => {
        server.reset();
        live = new Y.Doc();
        live.getMap('m').set('key', 'value');
        seedSnapshot(live, 3, Bytes.fromUint8Array);

        // A storage-backed update the squash folds in
        const before = Y.encodeStateVector(live);
        live.getMap('m').set('late', 'x');
        server.blobs.set('update-blob', Y.encodeStateAsUpdate(live, before));
        server.docs.set(`${MAIN}/updates/u1`, {
            updateStoragePath: 'update-blob',
            clientIDs: [live.clientID],
            clientClocks: [Y.getState(live.store, live.clientID)],
        });
    });

    const loseSquashAck = (alsoOnServer: () => void = () => {}) => {
        server.onCommitted = () => {
            if (server.docs.get(MAIN)?.epoch !== 1) return; // lock transactions
            server.onCommitted = null;
            alsoOnServer();
            throw unavailable();
        };
    };

    it('recognizes its own commit after a lost ack and reclaims what it replaced', async () => {
        loseSquashAck();

        const result = await squashDocument(squashContext(live));

        expect(result).toEqual({ success: true, epoch: 1 });
        expect(server.docs.get(MAIN)!.version).toBe(4); // committed once
        // Only the committed snapshot is left
        expect([...server.blobs.keys()]).toEqual([server.docs.get(MAIN)!.snapshotStoragePath]);
        expect([...server.docs.keys()]).toEqual([MAIN]);
    });

    it('recognizes it even when the lock lapsed before the retry', async () => {
        loseSquashAck(() => server.docs.set(LOCK, { owner: 'someone-else', createdAt: Date.now() }));

        const result = await squashDocument(squashContext(live));

        expect(result).toEqual({ success: true, epoch: 1 });
        expect([...server.blobs.keys()]).toEqual([server.docs.get(MAIN)!.snapshotStoragePath]);
        expect(server.docs.get(LOCK)!.owner).toBe('someone-else');
    });

    const onSnapshotUpload = (action: () => void) => {
        server.during = (call) => {
            if (call.startsWith(`upload ${MAIN}/snapshot_e1_`)) action();
        };
    };

    it('deletes its snapshot when the lock was lost during the upload', async () => {
        onSnapshotUpload(() => server.docs.set(LOCK, { owner: 'someone-else', createdAt: Date.now() }));

        const result = await squashDocument(squashContext(live));

        expect(result.success).toBe(false);
        expect(result.error?.message).toMatch(/Lock lost/);
        expect([...server.blobs.keys()].sort()).toEqual(['snap-old', 'update-blob']);
        expect(server.docs.get(MAIN)!.snapshotStoragePath).toBe('snap-old');
    });

    it('deletes its snapshot when another client committed first', async () => {
        onSnapshotUpload(() => {
            server.blobs.set('snap-fold', new Uint8Array([1]));
            server.docs.set(MAIN, { ...server.docs.get(MAIN), version: 4, snapshotStoragePath: 'snap-fold' });
        });

        const result = await squashDocument(squashContext(live));

        expect(result.success).toBe(false);
        expect(result.error?.message).toMatch(/Document changed/);
        expect([...server.blobs.keys()].sort()).toEqual(['snap-fold', 'snap-old', 'update-blob']);
        expect(server.docs.get(MAIN)!.snapshotStoragePath).toBe('snap-fold');
    });

    it('keeps its snapshot when the commit may have landed', async () => {
        // The commit lands, and nothing after it reaches the client
        server.onCommitted = () => {
            if (server.docs.get(MAIN)?.epoch !== 1) return;
            throw Object.assign(new Error('gone'), { code: 'internal' });
        };

        const result = await squashDocument(squashContext(live));

        expect(result.success).toBe(false);
        expect(server.blobs.has(server.docs.get(MAIN)!.snapshotStoragePath)).toBe(true);
    });
});
