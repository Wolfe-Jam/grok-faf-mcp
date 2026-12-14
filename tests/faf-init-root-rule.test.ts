/**
 * faf_init follows faf-cli's `faf init` folder rules (#201): FAF_ALLOWED_ROOTS
 * honoured, never home or /, a new project.faf only in a project root — all
 * before any folder is created — and no caller text in project.goal. The cases
 * live in tests/fixtures/faf-init-root.child.ts and run in a child `bun test`
 * whose HOME is a fresh folder inside the temp dir, so they never touch a real home.
 */
import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

describe.skipIf(process.platform === 'win32')('faf_init folder rules (#201)', () => {
  test('every case passes with a fake HOME', () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'grokfaf-init-root-')));
    const home = path.join(base, 'home');
    fs.mkdirSync(home, { recursive: true });
    try {
      const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, FAF_INIT_ROOT_CHILD: '1' };
      delete env.FAF_ALLOWED_ROOTS;
      const run = Bun.spawnSync(['bun', 'test', './tests/fixtures/faf-init-root.child.ts'], { cwd: path.join(import.meta.dir, '..'), env });
      const out = run.stdout.toString() + run.stderr.toString();
      if (run.exitCode !== 0) console.error(out);
      expect(run.exitCode).toBe(0);
      expect(out).toMatch(/\b9 pass\b/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 180000);
});
