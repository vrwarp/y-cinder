/**
 * What tsconfig.json makes tsc publish.
 */
import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(__dirname, '../..');
const config = ts.parseJsonConfigFileContent(
    ts.parseConfigFileTextToJson('tsconfig.json', fs.readFileSync(path.join(root, 'tsconfig.json'), 'utf-8')).config,
    ts.sys,
    root,
);

describe('published output', () => {
    it('keeps async functions native instead of emulating them with generators', () => {
        const source = fs.readFileSync(path.join(root, 'src/locking.ts'), 'utf-8');

        const { outputText } = ts.transpileModule(source, { compilerOptions: config.options });

        expect(outputText).toMatch(/async function/);
        expect(outputText).not.toContain('__awaiter');
    });
});

describe('published files', () => {
    it('does not emit source maps that point at unpublished sources', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
        expect(pkg.files).toEqual(['dist']);

        expect(config.options.declarationMap ?? false).toBe(false);
    });
});
