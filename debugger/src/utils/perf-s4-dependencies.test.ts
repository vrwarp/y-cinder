import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';
import { formatDataForDisplay } from './yjs-utils';

describe('formatDataForDisplay external dependencies', () => {
    it('tracks only the references that leave the update', () => {
        const source = new Y.Doc();
        source.clientID = 7;
        const text = source.getText('t');
        text.insert(0, 'a');
        const afterFirst = Y.encodeStateVector(source);
        // Prepending keeps every item separate, each referencing its neighbour.
        for (let i = 0; i < 50; i++) text.insert(0, 'b');
        const update = Y.encodeStateAsUpdate(source, afterFirst);

        const add = vi.spyOn(Set.prototype, 'add');
        const formatted = formatDataForDisplay({ update });
        const keys = add.mock.calls.filter(([v]) => typeof v === 'string' && v.startsWith('7:'));
        add.mockRestore();

        expect(keys.map(([v]) => v)).toEqual(['7:0']);
        expect(JSON.parse(formatted).update.__external_dependencies).toEqual([{ client: 7, clock: 0 }]);
    });
});
