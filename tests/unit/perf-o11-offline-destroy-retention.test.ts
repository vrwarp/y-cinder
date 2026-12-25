/**
 * A provider destroyed while offline must become collectable.
 *
 * The clock-skew probe is shared by every provider on a Firestore instance
 * and its write resolves only once the server acknowledges it, so offline
 * it stays pending for as long as the outage lasts. An offline initial sync
 * and an offline compact() both wait for it. A wait that outlives destroy()
 * pins the provider, and with it the whole Y.Doc, on that shared promise:
 * an app used offline would keep every document it ever opened in memory.
 *
 * Firestore is faked at the SDK boundary (the probe's write never settles)
 * and initial sync reports the client offline. The fakes are plain
 * functions: vi.fn() would record the contexts and retain the docs itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    probes: 0,
    syncs: 0,
    acknowledgeProbe: (() => undefined) as () => void,
}));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    const db = { __fake: 'firestore' };
    return {
        ...actual,
        getFirestore: () => db,
        collection: () => ({ kind: 'collection' }),
        doc: () => ({ kind: 'doc', id: 'probe' }),
        setDoc: () => {
            fake.probes++;
            return new Promise<void>(resolve => { fake.acknowledgeProbe = resolve; });
        },
        getDoc: async () => ({ data: () => ({ t: { toMillis: () => Date.now() } }) }),
        deleteDoc: async () => undefined,
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/storage')>()),
    getStorage: () => ({ __fake: 'storage' }),
}));

vi.mock('../../src/sync', async (importOriginal) => {
    const { CLIENT_OFFLINE } = await import('../../src/sync-policy');
    return {
        ...(await importOriginal<typeof import('../../src/sync')>()),
        performInitialSync: async () => {
            fake.syncs++;
            return { success: false, error: Object.assign(new Error('offline'), { code: CLIENT_OFFLINE }) };
        },
    };
});

import { FireProvider } from '../../src/provider';

setFlagsFromString('--expose_gc');
const gc: () => void = runInNewContext('gc');

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** Collects garbage until `ref` is dropped, or gives up after a few rounds. */
async function collected(ref: WeakRef<object>): Promise<boolean> {
    for (let i = 0; i < 10; i++) {
        await tick(); // a WeakRef target survives the job that created or read it
        gc();
        if (ref.deref() === undefined) return true;
    }
    return false;
}

const open = (path: string) =>
    new FireProvider({ firebaseApp: {} as any, ydoc: new Y.Doc(), path });

describe('a provider destroyed while offline', () => {
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** Opens a document offline, optionally compacts it, and closes it. */
    async function openAndClose(path: string, compact: boolean): Promise<WeakRef<Y.Doc>> {
        const provider = open(path);
        const doc = new WeakRef(provider.doc);
        await tick();
        const compaction = compact ? provider.compact() : undefined;
        await tick();
        await provider.destroy();
        // Ends with the provider rather than at the probe timeout
        await compaction;
        return doc;
    }

    it('is not kept alive by the pending clock-skew probe', async () => {
        const docs = [
            await openAndClose('docs/a', false),
            await openAndClose('docs/b', false),
        ];
        expect(fake.probes).toBe(1); // shared, and still pending

        for (const doc of docs) expect(await collected(doc)).toBe(true);
    });

    it('is not kept alive by a compaction waiting for that probe', async () => {
        const doc = await openAndClose('docs/c', true);
        expect(fake.probes).toBe(1);

        expect(await collected(doc)).toBe(true);
    });

    it('leaves the wait of the providers still open alone', async () => {
        const survivor = open('docs/d');
        await tick();
        await openAndClose('docs/e', false);
        expect(fake.probes).toBe(1);

        const syncsBefore = fake.syncs;
        fake.acknowledgeProbe(); // back online
        await tick();
        await tick();
        // Only the open provider syncs again
        expect(fake.syncs).toBe(syncsBefore + 1);

        await survivor.destroy();
    });
});
