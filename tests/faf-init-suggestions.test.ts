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

  test('a package.json description is offered with its source, and project.goal stays empty', async () => {
    const dir = path.join(base, 'tide-app');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'tide-app', version: '1.0.0', description: 'Tide tables for small harbours' }));
    const r: any = await client.callTool({ name: 'faf_init', arguments: { path: dir } });
    expect(r.isError).toBeFalsy();
    const text = textOf(r);
    expect(text).toMatch(/suggestions? for the goal and the six W's \(package\.json\)/);
    expect(text).toContain('Tide tables for small harbours');
    expect(text).toContain('Not written');
    const faf = parse(fs.readFileSync(path.join(dir, 'project.faf'), 'utf8'));
    expect(faf.project?.goal ?? '').not.toContain('Tide tables');
  });

  test('with nothing to suggest, the reply has no suggestion block', async () => {
    const dir = path.join(base, 'bare-app');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bare-app', version: '1.0.0' }));
    const r: any = await client.callTool({ name: 'faf_init', arguments: { path: dir } });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).not.toContain('Not written');
  });
});
