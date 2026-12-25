/**
 * The merge worker's lifetime: what an idle page keeps, and what happens
 * to a worker nobody waits for.
 *
 * The worker is a thread with its own copy of Yjs and the heap its largest
 * merge grew to. It must go away when it is not used, come back on demand,
 * and never take an in-flight request down with it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';

class FakeWorker {
    static instances: FakeWorker[] = [];

    onmessage: ((event: { data: any }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    posted: any[] = [];
    terminated = false;

    constructor(public url: string) {
        FakeWorker.instances.push(this);
    }

    postMessage(message: any): void {
        this.posted.push(message);
    }

    terminate(): void {
        this.terminated = true;
    }

    respond(index: number, payload: Record<string, unknown>): void {
        this.onmessage?.({ data: { id: this.posted[index].id, ...payload } });
    }
}

const g = globalThis as any;
const originalCreate = g.URL.createObjectURL;
const originalRevoke = g.URL.revokeObjectURL;

/** Longer than any idle limit, shorter than nothing that matters here. */
const LONG_IDLE_MS = 10 * 60_000;

const update = (): Uint8Array => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    doc.getMap('m').set('k', 1);
    return Y.encodeStateAsUpdate(doc);
};

const loadModule = async () => {
    vi.resetModules();
    return import('../../src/merge-utils');
};

let revoke: ReturnType<typeof vi.fn>;

beforeEach(() => {
    FakeWorker.instances = [];
    g.Worker = FakeWorker;
    let urls = 0;
    g.URL.createObjectURL = vi.fn(() => `blob:fake-${urls++}`);
    g.URL.revokeObjectURL = revoke = vi.fn();
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
});

afterEach(() => {
    delete g.Worker;
    g.URL.createObjectURL = originalCreate;
    g.URL.revokeObjectURL = originalRevoke;
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('idle shutdown', () => {
    it('terminates the worker once it has been idle, and starts a new one on demand', async () => {
        const mod = await loadModule();
        const first = mod.mergeUpdatesAsync([update()]);
        FakeWorker.instances[0].respond(0, { result: update() });
        await first;
        expect(FakeWorker.instances[0].terminated).toBe(false);

        await vi.advanceTimersByTimeAsync(LONG_IDLE_MS);
        expect(FakeWorker.instances[0].terminated).toBe(true);
        expect(revoke).toHaveBeenCalledWith('blob:fake-0');

        const second = mod.mergeUpdatesAsync([update()]);
        expect(FakeWorker.instances).toHaveLength(2);
        const result = update();
        FakeWorker.instances[1].respond(0, { result });
        expect(await second).toBe(result);
    });

    it('also stops a worker that was started but never used', async () => {
        const mod = await loadModule();
        expect(mod.isWorkerMergeAvailable()).toBe(true);

        await vi.advanceTimersByTimeAsync(LONG_IDLE_MS);

        expect(FakeWorker.instances[0].terminated).toBe(true);
        expect(mod.isWorkerMergeAvailable()).toBe(true);
    });

    it('does not count the time a request is in flight as idle', async () => {
        const mod = await loadModule();
        const done = mod.mergeUpdatesAsync([update()]);
        FakeWorker.instances[0].respond(0, { result: update() });
        await done;

        // Posted just before the idle limit, answered after it
        await vi.advanceTimersByTimeAsync(59_000);
        const late = mod.mergeUpdatesAsync([update()]);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(FakeWorker.instances).toHaveLength(1);
        expect(FakeWorker.instances[0].terminated).toBe(false);

        const result = update();
        FakeWorker.instances[0].respond(1, { result });
        expect(await late).toBe(result);
    });

    it('leaves no timer behind after an explicit terminate or a crash', async () => {
        const mod = await loadModule();
        expect(mod.isWorkerMergeAvailable()).toBe(true);
        mod.terminateMergeWorker();
        expect(vi.getTimerCount()).toBe(0);

        expect(mod.isWorkerMergeAvailable()).toBe(true);
        FakeWorker.instances[1].onerror?.({ message: 'boom' });
        expect(vi.getTimerCount()).toBe(0);
        expect(mod.isWorkerMergeAvailable()).toBe(false);
        expect(FakeWorker.instances).toHaveLength(2);
    });
});

describe('a request that times out', () => {
    it('stops the worker still computing it, so the next request gets a fresh one', async () => {
        const mod = await loadModule();
        const slow = mod.mergeUpdatesAsync([update()]);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await slow).toEqual(update());
        expect(FakeWorker.instances[0].terminated).toBe(true);

        const next = mod.mergeUpdatesAsync([update()]);
        expect(FakeWorker.instances).toHaveLength(2);
        expect(FakeWorker.instances[0].posted).toHaveLength(1);
        const result = update();
        FakeWorker.instances[1].respond(0, { result });
        expect(await next).toBe(result);
    });

    it('leaves the worker alone while it still owes another request', async () => {
        const mod = await loadModule();
        const merge = mod.mergeUpdatesAsync([update()]);
        const diff = mod.diffUpdateAsync(update(), new Uint8Array([0]));

        // The diff gives up after 5 s; the merge ahead of it is still running
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await diff).toEqual(Y.diffUpdate(update(), new Uint8Array([0])));
        expect(FakeWorker.instances[0].terminated).toBe(false);

        const result = update();
        FakeWorker.instances[0].respond(0, { result });
        expect(await merge).toBe(result);
        expect(FakeWorker.instances).toHaveLength(1);
    });
});

describe('the worker script object URL', () => {
    it('is revoked once the worker has loaded, not kept for its lifetime', async () => {
        const mod = await loadModule();
        expect(mod.isWorkerMergeAvailable()).toBe(true);
        // Revoking earlier could fail the worker's script fetch
        expect(revoke).not.toHaveBeenCalled();

        FakeWorker.instances[0].onmessage?.({ data: { type: 'ready' } });
        expect(revoke.mock.calls).toEqual([['blob:fake-0']]);

        // The worker keeps working, and stopping it does not revoke again
        const promise = mod.mergeUpdatesAsync([update()]);
        const result = update();
        FakeWorker.instances[0].respond(0, { result });
        expect(await promise).toBe(result);
        mod.terminateMergeWorker();
        expect(revoke).toHaveBeenCalledTimes(1);
    });
});

describe('gzip without the Compression Streams API', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('is refused without starting the worker or copying the blob to it', async () => {
        vi.stubGlobal('CompressionStream', undefined);
        const mod = await loadModule();

        await expect(mod.gzipBlobAsync(update())).rejects.toThrow('Compression Streams API unavailable');

        expect(FakeWorker.instances).toHaveLength(0);
    });
});
