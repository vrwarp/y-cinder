/**
 * destroyAllSubdocs waits for the providers of subdocs that were removed
 * earlier and are still flushing.
 *
 * Destroying the parent Y.Doc removes every subdoc, which detaches their
 * providers from the map before the parent provider's destroy() runs. Their
 * final flushes were left dangling: `ydoc.destroy(); await
 * provider.destroy();` returned while each subdoc's last edits were still
 * unwritten, and a serverless function exiting there lost them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';
import {
    destroyAllSubdocs,
    handleSubdocs,
    type SubdocContext,
    type SubProviderMap,
} from '../../src/subdocs';

/** A provider whose destroy() settles when the test says so. */
function makeProviders() {
    const flushes: Array<{ guid: string; finish: () => void; fail: (err: Error) => void }> = [];
    const ctx = {
        firebaseApp: {},
        parentPath: 'docs/parent',
        depth: 0,
        subdocLoadingMode: 'eager',
        createProvider: (config: any) => ({
            destroy: () => new Promise<void>((resolve, reject) => {
                flushes.push({ guid: config.ydoc.guid, finish: resolve, fail: reject });
            }),
        }),
    } as unknown as SubdocContext;
    return { ctx, flushes };
}

const settleMicrotasks = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe('destroyAllSubdocs with destroys already running', () => {
    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** A parent document with its subdocs wired to handleSubdocs. */
    function parentWithSubdocs(guids: string[]) {
        const { ctx, flushes } = makeProviders();
        const map: SubProviderMap = new Map();
        const parent = new Y.Doc();
        parent.on('subdocs', (event: any) => handleSubdocs(event, ctx, map));
        const docs = parent.getMap('docs');
        guids.forEach(guid => docs.set(guid, new Y.Doc({ guid })));
        expect(map.size).toBe(guids.length);
        return { parent, docs, map, flushes };
    }

    it('settles only once the flushes started by destroying the parent document have', async () => {
        const { parent, map, flushes } = parentWithSubdocs(['a', 'b']);

        parent.destroy();
        expect(flushes.map(f => f.guid).sort()).toEqual(['a', 'b']);

        let done = false;
        const destroyed = destroyAllSubdocs(map).then(() => { done = true; });
        await settleMicrotasks();
        expect(done).toBe(false);

        flushes[0].finish();
        await settleMicrotasks();
        expect(done).toBe(false);

        flushes[1].finish();
        await destroyed;
        // Each provider is destroyed once, not again by destroyAllSubdocs
        expect(flushes).toHaveLength(2);
    });

    it('waits for a removed subdoc alongside the remaining ones, even when its destroy fails', async () => {
        const { parent, docs, map, flushes } = parentWithSubdocs(['removed', 'kept']);

        docs.delete('removed');
        expect(flushes.map(f => f.guid)).toEqual(['removed']);

        let done = false;
        const destroyed = destroyAllSubdocs(map).then(() => { done = true; });
        expect(flushes.map(f => f.guid)).toEqual(['removed', 'kept']);
        flushes[1].finish();
        await settleMicrotasks();
        expect(done).toBe(false);

        flushes[0].fail(new Error('flush failed'));
        await expect(destroyed).resolves.toBeUndefined();
        parent.destroy();
    });

    it('does not wait for a removal that already settled', async () => {
        const { parent, docs, map, flushes } = parentWithSubdocs(['removed']);

        docs.delete('removed');
        flushes[0].finish();
        await settleMicrotasks();

        await expect(destroyAllSubdocs(map)).resolves.toBeUndefined();
        parent.destroy();
    });
});
