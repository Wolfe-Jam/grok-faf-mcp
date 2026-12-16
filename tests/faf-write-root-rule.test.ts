/**
 * faf_write follows faf init's root rule (faf-cli isRootOnlyFafName +
 * projectRootProblem, 8.16): a new project.faf, .faf or project.fafm in a
 * subfolder of a git repo without its own manifest is refused and nothing is
 * written. Other files, the repo root, and a package subfolder with its own
 * manifest are still written. Temp folders only.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { handleFafWrite } from '../src/handlers/fileHandler.js';

const textOf = (r: any): string => (r?.content ?? []).map((c: any) => c.text ?? '').join('\n');
const FAF = 'faf_version: 3.0\nproject:\n  name: tide-api\n';

describe('faf_write — a new project.faf only in a project root', () => {
  let base: string;
  let repo: string;
  let sub: string;
  let cwdBefore: string;

  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'grokfaf-write-root-')));
    repo = path.join(base, 'repo');
    sub = path.join(repo, 'docs');
    fs.mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'tide-api', version: '1.0.0' }));
    // faf_write is confined to the working folder: run from the temp base.
    cwdBefore = process.cwd();
    process.chdir(base);
  });

  afterAll(() => {
    process.chdir(cwdBefore);
    fs.rmSync(base, { recursive: true, force: true });
  });

  for (const name of ['project.faf', '.faf', 'project.fafm']) {
    test(`a new ${name} in a repo subfolder is refused; nothing is written`, async () => {
      const target = path.join(sub, name);
      const r: any = await handleFafWrite({ path: target, content: FAF });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('Nothing was written');
      expect(fs.existsSync(target)).toBe(false);
    });
  }

  test('the refusal names the file it did not create', async () => {
    const r: any = await handleFafWrite({ path: path.join(sub, 'project.fafm'), content: FAF });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('project.fafm');
  });

  test('an existing project.faf in a subfolder is still replaced with overwrite: true', async () => {
    const target = path.join(sub, 'project.faf');
    fs.writeFileSync(target, 'faf_version: 3.0\nproject:\n  name: old\n');
    const r: any = await handleFafWrite({ path: target, content: FAF, overwrite: true });
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(target, 'utf8')).toContain('tide-api');
    fs.rmSync(target);
  });

  test('a new folder outside git is still written', async () => {
    const target = path.join(base, 'new-app', 'project.faf');
    const r: any = await handleFafWrite({ path: target, content: FAF });
    expect(r.isError).toBeFalsy();
    expect(fs.existsSync(target)).toBe(true);
  });

  test('other files in the subfolder are still written', async () => {
    const target = path.join(sub, 'notes.md');
    const r: any = await handleFafWrite({ path: target, content: '# notes\n' });
    expect(r.isError).toBeFalsy();
    expect(fs.existsSync(target)).toBe(true);
  });

  test('the repo root and a package subfolder with its own manifest are still written', async () => {
    const root: any = await handleFafWrite({ path: path.join(repo, 'project.faf'), content: FAF });
    expect(root.isError).toBeFalsy();
    const pkg = path.join(repo, 'packages', 'tide-cli');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'tide-cli', version: '1.0.0' }));
    const p: any = await handleFafWrite({ path: path.join(pkg, 'project.faf'), content: FAF });
    expect(p.isError).toBeFalsy();
    expect(fs.existsSync(path.join(pkg, 'project.faf'))).toBe(true);
  });
});
