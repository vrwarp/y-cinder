/**
 * A merge worker whose script never loads.
 *
 * A page whose CSP lacks blob: in worker-src gets a Worker object and only
 * then an error event. The requests posted in between are ordinary work
 * (a fold that has downloaded all its inputs): they must run on the main
 * thread like every later one, not fail as if they had crashed the worker.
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
}

const g = globalThis as any;
const originalWorker = g.Worker;

const update = (clientID: number): Uint8Array => {
    const doc = new Y.Doc();
    doc.clientID = clientID;
    doc.getMap('m').set(`k${clientID}`, clientID);
    return Y.encodeStateAsUpdate(doc);
};

const loadModule = async () => {
    vi.resetModules();
    return import('../../src/merge-utils');
};

beforeEach(() => {
    FakeWorker.instances = [];
    g.Worker = FakeWorker;
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    g.Worker = originalWorker;
    vi.restoreAllMocks();
});

describe('merge worker that never loads', () => {
    it('answers the requests already posted to it on the main thread', async () => {
        const revoke = vi.spyOn(URL, 'revokeObjectURL');
        const mod = await loadModule();
        const updates = [update(1), update(2)];
        const stateVector = Y.encodeStateVectorFromUpdate(updates[0]);

        const plain = mod.mergeUpdatesAsync(updates);
        const meta = mod.mergeUpdatesWithMetaAsync(updates, { gc: true, snapshot: true });
        const diff = mod.diffUpdateAsync(updates[0], stateVector);
        const [worker] = FakeWorker.instances;
        expect(worker.posted).toHaveLength(3);

        worker.onerror?.({ message: 'blocked by CSP' });

        expect(await plain).toEqual(Y.mergeUpdates(updates));
        const { result, stateVector: sv } = await meta;
        const doc = new Y.Doc();
        Y.applyUpdate(doc, result);
        expect(doc.getMap('m').toJSON()).toEqual({ k1: 1, k2: 2 });
        expect(sv).toEqual(Y.encodeStateVector(doc));
        expect(await diff).toEqual(Y.diffUpdate(updates[0], stateVector));

        // ...and nothing is posted to a worker again
        expect(worker.terminated).toBe(true);
        expect(revoke).toHaveBeenCalledWith(worker.url);
        expect(mod.isWorkerMergeAvailable()).toBe(false);
        expect(await mod.mergeUpdatesAsync(updates)).toEqual(Y.mergeUpdates(updates));
        expect(FakeWorker.instances).toHaveLength(1);
    });

    it('still rejects a request whose input is corrupt', async () => {
        const mod = await loadModule();
        const corrupt = mod.mergeUpdatesAsync([update(1), new Uint8Array([1, 1, 1])]);
        const valid = mod.mergeUpdatesAsync([update(1), update(2)]);

        FakeWorker.instances[0].onerror?.({ message: 'blocked by CSP' });

        await expect(corrupt).rejects.toThrow();
        expect(await valid).toEqual(Y.mergeUpdates([update(1), update(2)]));
    });

    it('rejects when a restarted worker crashes after it had loaded', async () => {
        const mod = await loadModule();
        expect(mod.isWorkerMergeAvailable()).toBe(true);
        FakeWorker.instances[0].onmessage?.({ data: { type: 'ready' } });
        mod.terminateMergeWorker();

        // The successor has not loaded yet: its predecessor's state is gone
        const unloaded = mod.mergeUpdatesAsync([update(1), update(2)]);
        FakeWorker.instances[1].onerror?.({ message: 'blocked by CSP' });
        expect(await unloaded).toEqual(Y.mergeUpdates([update(1), update(2)]));

        mod.terminateMergeWorker();
        const crashed = mod.mergeUpdatesAsync([update(1), update(2)]);
        FakeWorker.instances[2].onmessage?.({ data: { type: 'ready' } });
        FakeWorker.instances[2].onerror?.({ message: 'out of memory' });
        await expect(crashed).rejects.toThrow('Worker crashed');
    });
});
