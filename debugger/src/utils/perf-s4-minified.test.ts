import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as Y from 'yjs';
import { extractYDocState } from './yjs-utils';

// A production build renames classes; simulate that for the ones inspected.
const classes: any[] = [Y.AbstractType, Y.ContentString, Y.ContentFormat];
const names = classes.map(c => c.name);
const rename = (c: any, value: string) => Object.defineProperty(c, 'name', { value, configurable: true });

describe('extractYDocState with minified class names', () => {
    beforeAll(() => classes.forEach((c, i) => rename(c, `_${i}`)));
    afterAll(() => classes.forEach((c, i) => rename(c, names[i])));

    it('still reads types that arrived through an update', () => {
        const source = new Y.Doc();
        source.getMap('m').set('a', 1);
        source.getText('t').insert(0, 'hi');
        source.getArray('l').insert(0, [2]);
        const target = new Y.Doc();
        Y.applyUpdate(target, Y.encodeStateAsUpdate(source));

        expect(extractYDocState(target)).toEqual({ m: { a: 1 }, t: 'hi', l: [2] });
    });
});
