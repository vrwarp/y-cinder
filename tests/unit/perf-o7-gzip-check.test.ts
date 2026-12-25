/**
 * The gzip round-trip check must not hold a second copy of the blob.
 *
 * gzipBlob inflates its own result and compares it with the input before
 * it is uploaded. Collecting the inflated stream first would keep a full
 * extra copy of a multi-MB snapshot alive; the check compares each chunk
 * as it arrives and drops it. Every other way for the check to fail must
 * still be caught.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { gunzipSync, gzipSync } from 'node:zlib';
import { gzipBlob } from '../../src/gzip';

/** Compressible, and different at every multiple of a chunk size. */
function blobOf(size: number): Uint8Array {
    const blob = new Uint8Array(size);
    for (let i = 0; i < size; i++) blob[i] = (i >> 8) & 0xff;
    return blob;
}

/** Replaces the inflated output of DecompressionStream by `chunks`. */
function stubInflated(chunks: Uint8Array[], onCancel?: () => void): void {
    vi.stubGlobal('DecompressionStream', class {
        writable = new WritableStream();
        readable = new ReadableStream({
            pull(controller) {
                const next = chunks.shift();
                if (next) controller.enqueue(next);
                else controller.close();
            },
            cancel() { onCancel?.(); },
        }, { highWaterMark: 0 });
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('gzipBlob round-trip check', () => {
    it('collects only the compressed stream, never the inflated one', async () => {
        const collected: number[] = [];
        const arrayBuffer = Response.prototype.arrayBuffer;
        vi.spyOn(Response.prototype, 'arrayBuffer').mockImplementation(async function (this: Response) {
            const buffer = await arrayBuffer.call(this);
            collected.push(buffer.byteLength);
            return buffer;
        });
        const blob = blobOf(300_000);

        const compressed = await gzipBlob(blob);

        expect(collected).toEqual([compressed.byteLength]);
        expect(gunzipSync(compressed).equals(blob)).toBe(true);
    });

    it('accepts any chunking of the inflated bytes', async () => {
        const blob = blobOf(10_000);
        stubInflated([blob.slice(0, 1), new Uint8Array(0), blob.slice(1, 9_999), blob.slice(9_999)]);

        expect((await gzipBlob(blob)).byteLength).toBeLessThan(gzipSync(blob).byteLength * 2);
    });

    it('rejects an inflated stream that is different, too short or too long', async () => {
        const blob = blobOf(10_000);
        const different = blob.slice();
        different[7_000] ^= 1;
        const longer = new Uint8Array(10_001);
        longer.set(blob);

        for (const chunks of [
            [different],
            [blob.slice(0, 5_000), different.slice(5_000)],
            [blob.slice(0, 9_999)],
            [],
            [longer],
            [blob.slice(), new Uint8Array(1)],
        ]) {
            stubInflated(chunks);
            await expect(gzipBlob(blob)).rejects.toThrow('does not reproduce the blob');
        }
    });

    it('stops inflating at the first difference', async () => {
        const blob = blobOf(10_000);
        const wrong = new Uint8Array(100).fill(9);
        const rest = [wrong, blob.slice(100), blob.slice()];
        const cancelled = vi.fn();
        stubInflated(rest, cancelled);

        await expect(gzipBlob(blob)).rejects.toThrow('does not reproduce the blob');

        expect(cancelled).toHaveBeenCalledTimes(1);
        expect(rest).toHaveLength(2);
    });
});
