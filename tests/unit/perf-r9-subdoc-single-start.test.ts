/**
 * A subdoc Yjs reports as both added and loaded (every locally created one)
 * is started once, so one that cannot be synced is reported once.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as Y from 'yjs';
import { handleSubdocs, type SubdocContext, type SubProviderMap } from '../../src/subdocs';

describe('starting a subdoc provider', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    function parentWith(createProvider: (config: any) => any) {
        const errors: any[] = [];
        const map: SubProviderMap = new Map();
        const parent = new Y.Doc();
        const ctx = {
            firebaseApp: {},
            parentPath: 'docs/parent',
            depth: 0,
            subdocLoadingMode: 'lazy',
            createProvider,
            onConnectionError: (error: any) => errors.push(error),
        } as unknown as SubdocContext;
        parent.on('subdocs', (event: any) => handleSubdocs(event, ctx, map));
        return { parent, map, errors };
    }

    it('tries a failing subdoc once per event', () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const createProvider = vi.fn(() => { throw new Error('bad path'); });
        const { parent, errors } = parentWith(createProvider);

        parent.getMap('docs').set('a', new Y.Doc({ guid: 'a' }));

        expect(createProvider).toHaveBeenCalledTimes(1);
        expect(errors).toHaveLength(1);
        parent.destroy();
    });

    it('still starts one that is only loaded later', () => {
        const createProvider = vi.fn(() => ({ destroy: async () => undefined }));
        const { parent, map } = parentWith(createProvider);
        const remote = new Y.Doc();
        remote.getMap('docs').set('a', new Y.Doc({ guid: 'a' }));
        Y.applyUpdate(parent, Y.encodeStateAsUpdate(remote));
        expect(map.size).toBe(0);

        (parent.getMap('docs').get('a') as Y.Doc).load();

        expect([...map.keys()]).toEqual(['a']);
        parent.destroy();
        remote.destroy();
    });
});
