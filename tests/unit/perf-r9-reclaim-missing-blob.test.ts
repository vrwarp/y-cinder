/**
 * A reclaim delete that finds its blob already gone still checks the
 * pointer.
 *
 * The first delete can succeed with its response lost, so that a repeat
 * (the SDK's retry, or a later cycle) gets the 404. A pointer re-sent in
 * between would otherwise stay behind a missing blob.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const uploads = vi.hoisted(() => [] as string[]);
const livePointers = vi.hoisted(() => new Set<string>());

vi.mock('@firebase/storage', () => ({
    ref: (_storage: unknown, path: string) => ({ fullPath: path }),
    deleteObject: async () => {
        throw Object.assign(new Error('gone'), { code: 'storage/object-not-found' });
    },
    uploadBytes: async (r: { fullPath: string }) => { uploads.push(r.fullPath); },
    getMetadata: async () => ({}),
}));

vi.mock('@firebase/firestore', () => ({
    getDocFromServer: async (pointer: { id: string }) => ({ exists: () => livePointers.has(pointer.id) }),
}));

import { deleteUpdateBlobs } from '../../src/storage-blobs';

describe('deleteUpdateBlobs on a blob that is already gone', () => {
    beforeEach(() => {
        uploads.length = 0;
        livePointers.clear();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('uploads it again only for a pointer that was re-sent', async () => {
        livePointers.add('resent');
        const entry = (id: string) => ({
            path: `docs/a/large_updates/${id}.bin`,
            pointer: { id } as any,
            payload: new Uint8Array([1, 2, 3]),
        });

        await expect(deleteUpdateBlobs({} as any, [entry('resent'), entry('consumed')])).resolves.toEqual([]);

        expect(uploads).toEqual(['docs/a/large_updates/resent.bin']);
    });
});
