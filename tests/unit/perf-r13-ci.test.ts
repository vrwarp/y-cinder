import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync(resolve(__dirname, '../../.github/workflows/test.yml'), 'utf-8');

describe('CI aggregate "test" check', () => {
    // Branch protection counts a skipped required check as passed
    it('is never skipped, and passes only if every shard did', () => {
        const job = workflow.slice(workflow.indexOf('\n  test:\n'));
        expect(job).toContain('needs: shard');
        expect(job).toContain('if: ${{ always() }}');
        expect(job).toContain('test "${{ needs.shard.result }}" = success');
    });
});
