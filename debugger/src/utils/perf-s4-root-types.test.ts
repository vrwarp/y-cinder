import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';
import { extractYDocState } from './yjs-utils';

const receive = (source: Y.Doc) => {
    const target = new Y.Doc();
    Y.applyUpdate(target, Y.encodeStateAsUpdate(source));
    return target;
};

describe('extractYDocState root type detection', () => {
    it('does not scan the struct store for each root type', () => {
        const source = new Y.Doc();
        for (let i = 0; i < 5; i++) source.getArray(`list${i}`).insert(0, [i]);
        const target = receive(source);
        const iterate = vi.spyOn(target.store.clients, Symbol.iterator);

        const state = extractYDocState(target);

        expect(iterate).not.toHaveBeenCalled();
        expect(state.list4).toEqual([4]);
    });

    it('keeps a text a text after its first character was deleted', () => {
        const source = new Y.Doc();
        source.getText('t').insert(0, 'xab');
        source.getText('t').delete(0, 1);

        expect(extractYDocState(receive(source)).t).toBe('ab');
    });

    it('keeps a text that starts with an embed a text', () => {
        const source = new Y.Doc();
        source.getText('t').insert(0, 'ab');
        source.getText('t').insertEmbed(0, { image: 'i' });

        expect(typeof extractYDocState(receive(source)).t).toBe('string');
    });
});
