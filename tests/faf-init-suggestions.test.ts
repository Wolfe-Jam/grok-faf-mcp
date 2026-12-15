/**
 * #190: faf_init lists faf-cli's suggestions for the goal and six W's, each with
 * its source, and writes none of them (the human slots are the user's).
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse } from 'yaml';
import { GrokFafMcpServer } from '../src/server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const textOf = (r: any): string => (r?.content ?? []).map((c: any) => c.text ?? '').join('\n');

describe('#190 — faf_init offers faf-cli suggestions, writes none', () => {
  let server: GrokFafMcpServer;
  let client: Client;
  let base: string;

  beforeAll(async () => {
    delete process.env.FAF_ALLOWED_ROOTS;
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'grokfaf-suggest-')));
    server = new GrokFafMcpServer({ transport: 'stdio', fafEnginePath: 'native' });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.getServer().connect(serverT);
    client = new Client({ name: 'init-suggest', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientT);
  });

  afterAll(async () => {
    try { await client.close(); } catch { /* */ }
    try { await server.getServer().close(); } catch { /* */ }
    fs.rmSync(base, { recursive: true, force: true });
  });

  const SLOTS = ['who', 'what', 'why', 'where', 'when', 'how'];
  const humanSlots = (dir: string) => {
    const faf = parse(fs.readFileSync(path.join(dir, 'project.faf'), 'utf8'));
    return [faf.project?.goal ?? '', ...SLOTS.map((w) => faf.human_context?.[w] ?? '')];
  };

  test('a package.json description is offered with its source; all seven slots stay empty', async () => {
    const dir = path.join(base, 'tide-app');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'tide-app', version: '1.0.0', description: 'Tide tables for small harbours' }));
    const r: any = await client.callTool({ name: 'faf_init', arguments: { path: dir } });
    expect(r.isError).toBeFalsy();
    const text = textOf(r);
    expect(text).toMatch(/suggestions? for the goal and the six W's \(package\.json\):/);
    expect(text).toMatch(/  • [a-z_.]+: "Tide tables for small harbours" \(from package\.json[^)]*\)/);
    expect(text).toContain('Not written: ask the user to confirm each one.');
    expect(text).not.toContain('faf go');
    expect(humanSlots(dir)).toEqual(['', '', '', '', '', '', '']);
  });

  test('README sections give several suggestions, each sourced; none is written', async () => {
    const dir = path.join(base, 'harbour-log');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'harbour-log', version: '1.0.0' }));
    fs.writeFileSync(path.join(dir, 'README.md'), [
      '# harbour-log', '', 'A logbook for harbour masters to record arrivals and departures.', '',
      '## Why', '', 'Paper logbooks get wet and lost, and nobody can search them.', '',
      '## Who', '', 'Harbour masters at small fishing ports.', '',
    ].join('\n'));
    const r: any = await client.callTool({ name: 'faf_init', arguments: { path: dir, force: true } });
    expect(r.isError).toBeFalsy();
    const text = textOf(r);
    const lines = text.split('\n').filter((l) => l.startsWith('  • '));
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const l of lines) expect(l).toMatch(/^  • [a-z_.]+: ".+" \(from .+\)$/);
    expect(text).toContain('README.md');
    expect(text).not.toContain('faf go');
    expect(humanSlots(dir)).toEqual(['', '', '', '', '', '', '']);
  });

  test('with nothing to suggest, the reply is the plain confirmation and score', async () => {
    const dir = path.join(base, 'bare-app');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bare-app', version: '1.0.0' }));
    const r: any = await client.callTool({ name: 'faf_init', arguments: { path: dir } });
    expect(r.isError).toBeFalsy();
    const text = textOf(r);
    expect(text).toContain(`Created project.faf in ${dir}`);
    expect(text).toMatch(/Score: .+\(always-33\)/);
    expect(text).not.toMatch(/suggestions? for the goal/);
    expect(text.trimEnd().endsWith('✪ 100%.')).toBe(true);
  });
});
