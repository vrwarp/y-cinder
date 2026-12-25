/**
 * A subdoc whose provider cannot be created does not stop its parent.
 *
 * FireProvider's constructor rejects a guid that makes no valid Firestore
 * path, e.g. a URL ("//"). It runs inside Yjs's 'subdocs' event: the
 * exception skipped the remaining subdocs, and because Yjs never finished
 * cleaning up that transaction, the parent document emitted no 'update'
 * again (so its provider saved nothing more) while every later transaction
 * piled up in memory. Any peer could trigger it by inserting such a subdoc.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';
import { handleSubdocs, type SubdocContext, type SubProviderMap } from '../../src/subdocs';
import { validateProviderConfig } from '../../src/provider-policy';

const BAD_GUID = 'https://example.com/page';

describe('a subdoc whose provider cannot be created', () => {
    let parent: Y.Doc;
    let map: SubProviderMap;
    let errors: any[];

    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        parent = new Y.Doc();
        map = new Map();
        errors = [];
        const ctx = {
            firebaseApp: {},
            parentPath: 'docs/parent',
            depth: 0,
            maxUpdatesThreshold: 50,
            maxWaitTime: 500,
            maxAggregationTime: 5000,
            subdocLoadingMode: 'eager',
            // What the FireProvider constructor checks first
            createProvider: (config: any) => {
                validateProviderConfig(config);
                return { path: config.path, destroy: async () => undefined };
            },
            onConnectionError: (error: any) => errors.push(error),
        } as unknown as SubdocContext;
        parent.on('subdocs', (event: any) => handleSubdocs(event, ctx, map));
    });

    afterEach(() => {
        parent.destroy();
        vi.restoreAllMocks();
    });

    it('is reported, and the other subdocs of the same change still sync', () => {
        const bad = new Y.Doc({ guid: BAD_GUID });
        parent.transact(() => {
            const docs = parent.getArray('docs');
            docs.push([new Y.Doc({ guid: 'first' }), bad, new Y.Doc({ guid: 'last' })]);
        });

        expect([...map.keys()]).toEqual(['first', 'last']);
        expect(errors[0]).toEqual({
            code: 'subdoc-provider-failed',
            message: expect.stringContaining('Invalid Firestore path'),
            path: `docs/parent/subdocs/${BAD_GUID}`,
            doc: bad,
        });
        expect(new Set(errors.map(e => e.doc))).toEqual(new Set([bad]));
    });

    it('leaves the parent emitting updates and retaining no transactions', () => {
        const remote = new Y.Doc();
        remote.getMap('docs').set('page', new Y.Doc({ guid: BAD_GUID }));
        const insertion = Y.encodeStateAsUpdate(remote);
        remote.destroy();

        expect(() => Y.applyUpdate(parent, insertion)).not.toThrow();

        let updates = 0;
        parent.on('update', () => { updates++; });
        for (let i = 0; i < 10; i++) parent.getMap('edits').set('n', i);

        expect(updates).toBe(10);
        expect(parent._transactionCleanups).toHaveLength(0);
    });
});
