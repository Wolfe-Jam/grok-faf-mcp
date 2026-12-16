/**
 * 🏁 WJTTC — grok-faf-mcp publishes to npm through OIDC Trusted Publishing (2.3.0)
 *
 * A GitHub release runs publish-npm.yml: no npm token in the repo, id-token
 * write, environment `npm` (npm's Trusted Publisher names this workflow file
 * and environment), Node 24 for npm 11.5.1+, and a version already on npm (a
 * hand publish) is not published again.
 */
import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';

const ROOT = path.join(__dirname, '..');
const read = (f: string): string => fs.readFileSync(path.join(ROOT, f), 'utf-8');

describe('🏁 WJTTC — npm publish through OIDC', () => {
  test('on release: no token, id-token write, environment npm, Node 24, a hand publish is not re-published', () => {
    const t = read('.github/workflows/publish-npm.yml');
    const wf = parse(t);
    expect(wf.on.release.types).toEqual(['published']);
    const job = wf.jobs.publish;
    expect(job.environment).toBe('npm');
    expect(job.permissions['id-token']).toBe('write');
    expect(t).not.toMatch(/NPM_TOKEN|_authToken|secrets\./);
    expect(t).toContain('unset NODE_AUTH_TOKEN');
    const node = job.steps.find((s: { uses?: string }) => String(s.uses ?? '').startsWith('actions/setup-node'));
    expect(node.with['node-version']).toBe('24.x');
    expect(JSON.stringify(job.steps)).toContain('already on npm');
    expect(t).toContain('registry.npmjs.org/grok-faf-mcp/');
    // a pre-release version never reaches npm's latest
    expect(t).toContain('case "$PV" in *-*)');
  });

  test('every run publishes a tag equal to package.json (a manual retry too), never a prerelease; the registry publish waits for npm', () => {
    const t = read('.github/workflows/publish-npm.yml');
    const job = parse(t).jobs.publish;
    const tagStep = job.steps.find((s: { name?: string }) => s.name === 'package.json version == release tag');
    expect(tagStep.if).toBeUndefined();
    expect(tagStep.run).toContain('GITHUB_REF_TYPE" = "tag"');
    expect(job.if).toContain('prerelease');
    expect(read('.github/workflows/publish-mcp-registry.yml')).toMatch(/registry\.npmjs\.org\/\$\{PKG\}\/\$\{VER\}/);
  });
});
