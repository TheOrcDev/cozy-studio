import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));

describe('hosted Neon Function bundle', () => {
  it('bundles for Node without unresolved bun: imports', () => {
    const result = spawnSync(
      'bunx',
      [
        'esbuild',
        'apps/local-server/src/hosted/function.ts',
        '--bundle',
        '--platform=node',
        '--format=esm',
        '--target=node24',
        '--packages=bundle',
        '--external:sharp',
        '--external:pg',
        '--loader:.md=text',
        '--outfile=/tmp/studio-function.mjs',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(result.stderr, result.stderr).not.toMatch(/Could not resolve/);
    expect(result.status, result.stderr).toBe(0);
  }, 30_000);
});
