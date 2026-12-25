/**
 * scripts/bundle-worker.js output: what it costs the published package and
 * the tools that watch src/.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(__dirname, '../..');
const blob = path.join(root, 'src/generated/merge-worker-blob.ts');
const bundleWorker = () =>
    execFileSync('node', [path.join(root, 'scripts/bundle-worker.js')], { stdio: 'pipe' });

// Spawns node and esbuild, which can take a while on a loaded machine
describe('bundle-worker', { timeout: 60_000 }, () => {
    it('types the blob as string so the .d.ts does not repeat the whole bundle', () => {
        bundleWorker();

        expect(fs.readFileSync(blob, 'utf-8')).toContain('export const MERGE_WORKER_CODE: string = `');
    });

    it('does not touch an output that is already up to date', () => {
        bundleWorker();
        const past = new Date('2020-01-01T00:00:00Z');
        fs.utimesSync(blob, past, past);

        bundleWorker();

        expect(fs.statSync(blob).mtime).toEqual(past);
    });
});
