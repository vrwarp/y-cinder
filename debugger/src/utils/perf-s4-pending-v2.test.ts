import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { extractYDocState } from './yjs-utils';

describe('extractYDocState pending structs', () => {
    it('lists the structs Yjs is really holding back', () => {
        const source = new Y.Doc();
        source.getText('t').insert(0, 'base');
        const baseStateVector = Y.encodeStateVector(source);
        source.getText('t').insert(4, 'more');

        const target = new Y.Doc();
        Y.applyUpdate(target, Y.encodeStateAsUpdate(source, baseStateVector));

        const state = extractYDocState(target);

        expect(state.__pendingStructs.count).toBe(1);
        expect(state.__pendingStructs.preview[0]).toMatchObject({ client: source.clientID, clock: 4 });
    });
});
