/**
 * The published package declares which modules have load-time side effects, so
 * that a consumer's bundler can drop the ones it does not use (and the
 * Firebase/Yjs imports they would otherwise keep alive).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const root = path.resolve(__dirname, '../..');
let pkg: string;

async function bundle(source: string): Promise<string> {
    const result = await esbuild.build({
        stdin: { contents: source, resolveDir: pkg },
        bundle: true,
        format: 'esm',
        write: false,
        minify: true,
        external: ['yjs', 'lib0', 'firebase', '@firebase/*'],
    });
    return result.outputFiles[0].text;
}

describe('package sideEffects', { timeout: 60_000 }, () => {
    beforeAll(async () => {
        pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'y-cinder-pkg-'));
        fs.copyFileSync(path.join(root, 'package.json'), path.join(pkg, 'package.json'));
        const src = path.join(root, 'src');
        await esbuild.build({
            entryPoints: [...fs.readdirSync(src), 'generated/merge-worker-blob.ts']
                .filter((f) => f.endsWith('.ts'))
                .map((f) => path.join(src, f)),
            outbase: src,
            outdir: path.join(pkg, 'dist'),
            format: 'esm',
        });
    }, 60_000);

    afterAll(() => fs.rmSync(pkg, { recursive: true, force: true }));

    it('lets a bundler drop the modules a constant import does not use', async () => {
        const out = await bundle(`import { EPOCH_KEY } from './dist/index.js'; console.log(EPOCH_KEY);`);

        expect(out).toContain('"epoch"');
        // Imported by provider.ts and utils.ts only, neither of which is used.
        expect(out).not.toMatch(/lib0\/(observable|encoding)/);
    });

    it('keeps the worker entry, which is imported for its side effects', async () => {
        const out = await bundle(`import './dist/merge-worker.js';`);

        expect(out).toContain('onmessage');
    });
});
