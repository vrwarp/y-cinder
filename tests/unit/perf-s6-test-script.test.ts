/**
 * scripts/test.sh: a filtered run has to run only what was asked for.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const script = path.resolve(__dirname, '../../scripts/test.sh');
let bin: string;

describe('test.sh', { timeout: 60_000 }, () => {
    beforeAll(() => {
        // Stands in for npx: `firebase emulators:exec ... <command>` runs the
        // command in a new shell, anything else reports its arguments.
        bin = fs.mkdtempSync(path.join(os.tmpdir(), 'y-cinder-npx-'));
        fs.writeFileSync(
            path.join(bin, 'npx'),
            '#!/bin/sh\nif [ "$1" = firebase ]; then shift 4; exec sh -c "$1"; fi\nprintf \'arg:%s\\n\' "$@"\n',
            { mode: 0o755 },
        );
    });

    afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

    it('passes a test name containing spaces through as one argument', () => {
        const out = execFileSync('bash', [script, '-t', 'two words | (more)'], {
            env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
            encoding: 'utf-8',
        });

        expect(out).toContain('arg:-t\narg:two words | (more)\n');
    });
});
