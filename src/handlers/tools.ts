import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import * as os from 'os';
import { FafEngineAdapter } from './engine-adapter';
import { fileHandlers, FAF_WRITE_DESCRIPTION, FAF_WRITE_INPUT_SCHEMA } from './fileHandler';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import YAML from 'yaml';
import { FuzzyDetector } from '../utils/fuzzy-detector';
import { findFafFile } from '../utils/faf-file-finder.js';
import { confinePath, PathConfinementError } from '../utils/safe-path';
import { zephScore, zephEnabled } from '../zeph/zeph-score.js';
import { evaluateGate, GATE_DEFAULTS, frcEnabled, estimateTokens } from '../frc/gate.js';
import { parseFaf, listSections, getSection } from '../frc/retrieve.js';
import { parseFafm, selectFacts, summarizeMemory, type MemoryFact } from '../frc/memory.js';
import { VERSION } from '../version';
import { resolveProjectPath } from '../utils/path-resolver';
import { getRAGIntegrator } from '../rag/index.js';
import { runRefreshBlend, type RefreshMode } from '../orchestrator/refresh-blend';
import { RefreshReceiptsLog } from '../telemetry/refresh-receipts';
import { FafmRefreshReceiptsLog, type FafmRefreshMode } from '../telemetry/fafm-refresh-receipts';
import { FrcUsageReceiptsLog, type FrcTool } from '../telemetry/frc-usage-receipts';
import { orchestrate } from '../orchestrator/recommendation';
import { getOrchestrationPolicy } from '../orchestrator/get-policy';
// v1.4.1: single-source scoring — port-then-wire the truthful scorer into the
// live FafToolHandler (grok has no ChampionshipToolHandler wired). faf_score
// now reads faf-cli's real scoreFafYaml (the IANA-spec one) instead of the
// legacy 40+30+15+14 file-presence pseudo-score. NEVER reimplement scoring
// or the tier ladder here — that's exactly the drift the v1.4.x line set out
// to kill across the FAF MCP family. Mirror of faf-mcp 2.1.1 + claude-faf-mcp
// 5.6.1 — same single-source faf-cli path, adapted to grok's handler shape.
//
// Imported via ../utils/faf-cli-bridge.js — a one-file re-export that pins
// the relative dist path (faf-cli 6.7.1's `bun` exports condition resolves to
// a non-shipped src/, breaking the test runner). Both Node and Bun load the
// same compiled module through the bridge. Bridge is removable once faf-cli
// drops the bad `bun` condition.
import { fafCli } from '../utils/faf-cli-bridge.js';

/**
 * Glama Core-tier (v1.5.5) — the advertised default surface is GFM's Grok value:
 * the re-grounding trio, the RAG surface, the orchestration substrate, and the
 * FAF essentials. All 8 Grok-driven tools (refresh_*, rag_*, orchestration) lead;
 * we never trim Grok-driven features. FAF_TOOLS=all adds the low-level utilities.
 * Every tool stays callable by name in callTool regardless of advertisement.
 */
const CORE_TOOLS = new Set<string>([
  // Grok-driven (the identity — re-ground, RAG, orchestration)
  'refresh_faf', 'refresh_fafm', 'refresh_blend',
  'rag_query', 'rag_cache_stats', 'rag_cache_clear',
  'faf_orchestrate_recommendation', 'faf_get_orchestration_policy',
  // FAF essentials
  'faf_init', 'faf_score', 'faf_sync', 'faf_trust',
]);

/**
 * Retired claude-port leftovers — never Grok-driven, never advertised.
 * Joke/dup explainers (faf_about, faf_what), obscure (faf_friday), Claude-Desktop-
 * specific (faf_guide), thin (faf_status), merged into faf_sync (faf_bi_sync).
 * faf_enhance is gone (not retired-callable): silent DNA clobber — same drop as
 * faf-cli and claude-faf-mcp. Kept callable for back-compat; not part of the surface.
 */
const RETIRED_TOOLS = new Set<string>([
  'faf_about', 'faf_what', 'faf_friday', 'faf_guide',
  'faf_status', 'faf_bi_sync',
]);

/**
 * Phase III (FRC — FAF-RAG-Collections) module tools. Advertised ONLY when the
 * module is enabled (frcEnabled(): USE_FRC=1) — off by default, same rollout
 * discipline as USE_ZEPH in Phase II. Callable regardless (back-compat); just
 * not on the surface until opted in.
 */
const FRC_TOOLS = new Set<string>([
  'faf_gate',
  'faf_section',
  'faf_memory',
]);

/** The parts of a sync result the reply reads. */
interface SyncReply { message?: string; output?: string; refused?: unknown[] }

export class FafToolHandler {
  constructor(private engineAdapter: FafEngineAdapter) {}

  async listTools() {
    const allTools = [
        {
          name: 'faf_about',
          description: 'Learn what .faf format is',
          inputSchema: {
            type: 'object',
            properties: {},
          }
        },
        {
          name: 'faf_what',
          description: 'Quick explanation of .faf format',
          inputSchema: {
            type: 'object',
            properties: {},
          }
        },
        {
          name: 'faf_status',
          description: 'Check if project has project.faf',
          inputSchema: {
            type: 'object',
            properties: {},
          }
        },
        {
          name: 'faf_score',
          description: 'Score a project\'s AI-readiness 0–100% against the fixed 33-slot context model — how much project DNA an agent has before it has to guess. Deterministic: the same .faf always scores the same. Returns the score, tier, and per-slot breakdown.',
          annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              details: { type: 'boolean', description: 'Include detailed breakdown and improvement suggestions' }
            },
          }
        },
        {
          name: 'faf_gate',
          description: `Phase III — the pre-promotion quality gate. Scores + sizes a .faf candidate and returns a deterministic promote/hold verdict BEFORE it goes to a Grok Collection — "better candidates for Collections, not better search." Built from faf_score + a token estimate; makes no Collections call. Promote IFF faf_score >= min_score AND tokens <= max_tokens (defaults ${GATE_DEFAULTS.minScore}/${GATE_DEFAULTS.maxTokens}); on hold it returns the actionable gaps.`,
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Optional project path; defaults to the confined project root.' },
              min_score: { type: 'number', description: `Minimum faf_score to promote (default ${GATE_DEFAULTS.minScore}).` },
              max_tokens: { type: 'number', description: `Maximum estimated tokens to promote (default ${GATE_DEFAULTS.maxTokens}).` }
            },
          }
        },
        {
          name: 'faf_section',
          description: `Phase III — structure-aware retrieval. Returns an EXACT, WHOLE .faf section by dotted path (e.g. "stack", "stack.backend", "human_context"), structure and relationships preserved — the deterministic complement to Collections' blind ~1024-token chunking (which flattens a .faf). Omit "section" to list every available path. No LLM, no Collections call: parse → resolve path → return the whole subtree as YAML.`,
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Optional project path; defaults to the confined project root.' },
              section: { type: 'string', description: 'Dotted path to retrieve (e.g. "stack.backend"). Omit to list all available section paths.' }
            },
          }
        },
        {
          name: 'faf_memory',
          description: `Phase III — structured portable memory. Query the durable .fafm model (decisions/invariants/conventions/WHY) by type/tag/priority/text instead of scrolling a flat GROK.md. Omit all filters for a structured summary (counts by type/priority + tag vocabulary + index). NOTE: .fafm is NOT scored — this SELECTS and returns facts (provenance preserved), it never grades them. Read-only; complements refresh_fafm/recall.`,
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              soul: { type: 'string', description: "Soul to query: 'default' (soul.fafm or first *.fafm) or '<name>' for <name>.fafm. Default 'default'." },
              type: { type: 'string', description: 'Filter by fact type (e.g. "feedback", "reference", "project").' },
              tag: { type: 'string', description: 'Filter by a tag the fact must carry.' },
              priority: { type: 'string', description: 'Filter by priority (e.g. "critical", "high").' },
              query: { type: 'string', description: 'Case-insensitive substring match against fact text.' },
              limit: { type: 'number', description: 'Max facts to return (default 20).' }
            },
          }
        },
        {
          name: 'refresh_faf',
          description: 'Re-ground on the live .faf — re-read + re-score the current project DNA, report drift vs your last-known score, and return the fresh context. The explicit re-grounding primitive for long sessions: drift → refresh → re-grounded. Built for Grok, by request.',
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              baseline: { type: 'number', description: 'Your last-known score (0-100). If provided, the drift delta is reported.' },
              path: { type: 'string', description: 'Project directory or .faf path (supports ~). Defaults to the session working directory.' }
            },
          }
        },
        {
          name: 'refresh_fafm',
          description: 'Reload the latest structured memory (`.fafm`) for one or more souls into the current session. Returns a stamped delta by default (added/updated facts since last refresh or a given timestamp). Use `verbatim: true` to receive the full current `.fafm` content instead. Reads your files and writes a refresh receipt (.fafm-refresh-receipts.json) to the project folder. Always returns a content hash + timestamp stamp. Complements `recall`, `load_soul`, and `etch` — does not replace them.',
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              soul: {
                type: 'string',
                description: "Specific soul to refresh. Omit or use 'default' for the primary memory layer. Use 'all' to refresh every available soul.",
                default: 'default',
              },
              verbatim: {
                type: 'boolean',
                description: 'If true, returns the full current .fafm content for the requested soul(s) instead of a delta. Use sparingly — deltas are preferred for normal operation.',
                default: false,
              },
              since: {
                type: 'string',
                format: 'date-time',
                description: 'Optional ISO timestamp. Only return facts modified after this time. Ignored when verbatim=true.',
              },
            },
            additionalProperties: false,
          },
        },
        {
          name: 'faf_orchestrate_recommendation',
          description: 'Heavy orchestrator — given current substrate state, returns a structured recommendation about drift: which refresh to call (or `no_action`), why, how severe, and the underlying signals. ADVISORY ONLY — never auto-fires. Composes the full 1.5 substrate (drift detection · contradiction check · repeat-offender · take-a-hint · refresh history). Writes a recommendation receipt on every call (auditable trail, no silent decisions). Read-only WRT substrate state.',
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: 'faf_get_orchestration_policy',
          description: 'Introspect the effective orchestration policy WITHOUT running the orchestrator. Returns `{ tier, thresholds, source, overrides_applied }` — what aggressiveness tier the next `faf_orchestrate_recommendation` call would use, and whether it came from defaults or a `.faf:orchestration:` override. No drift detection, no signals, no receipt — pure introspection. Read-only.',
          annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'Optional explicit `.faf` file path or project directory (supports ~). When omitted, the live process cwd is searched for project.faf / .faf.',
              },
            },
            additionalProperties: false,
          },
        },
        {
          name: 'refresh_blend',
          description: 'Baked-in two-intensity refresh (Cmd+R / Cmd+Shift+R analog). Fires BOTH `refresh_faf` + `refresh_fafm` in one call. `mode: "blend"` (default) = light `.faf` + delta `.fafm` — the everyday re-ground. `mode: "nuke"` = light `.faf` + verbatim `.fafm` — the hard reload for polluted session memory. Intensity matches drift rate per layer.',
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              mode: {
                type: 'string',
                enum: ['blend', 'nuke'],
                description: "'blend' (Cmd+R analog, default) = .faf + .fafm delta. 'nuke' (Cmd+Shift+R analog) = .faf + .fafm verbatim.",
                default: 'blend',
              },
              baseline: { type: 'number', description: 'For refresh_faf: your last-known score (0-100). Drift delta reported if provided.' },
              path: { type: 'string', description: 'For refresh_faf: project directory or .faf path (supports ~).' },
              soul: { type: 'string', description: "For refresh_fafm: specific soul. Omit or 'default' for primary; 'all' for every soul." },
              since: { type: 'string', format: 'date-time', description: 'For refresh_fafm (delta mode only): ISO timestamp. Only facts modified after this. Ignored when mode=nuke (verbatim).' },
            },
            additionalProperties: false,
          },
        },
        {
          name: 'faf_init',
          description: 'Create a project.faf — the IANA-registered context file (application/vnd.faf+yaml) that gives Grok persistent project DNA (stack, structure, intent) in one portable file, so an agent reads the whole project cold each session instead of re-discovering it. Writes project.faf to the target directory (created if missing) and refuses to overwrite an existing context file unless `force` is set. Run once at project start, or with `force` to regenerate, then call faf_score to check readiness. Returns a text confirmation with the written file path and the detected project type, plus any suggestions faf-cli finds in the repo for the goal and six W\'s, each with its source. None is written: ask the user to confirm each one.',
          annotations: {
            title: 'Initialize project.faf',
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: false
          },
          inputSchema: {
            type: 'object',
            properties: {
              force: { type: 'boolean', description: 'Overwrite an existing project.faf. Default false: if a context file already exists, faf_init refuses and leaves it untouched.' },
              directory: { type: 'string', description: 'Absolute or ~-relative project directory to initialize; created if it does not exist. Defaults to the current working directory.' },
              path: { type: 'string', description: 'Alias for `directory`; takes precedence if both are supplied.' },
              projectName: { type: 'string', description: 'Project name used to resolve the directory via the Projects convention when no directory/path is given.' }
            },
          }
        },
        {
          name: 'faf_trust',
          description: 'Validate a project.faf with faf-cli — confirm the context file is well-formed and parses cleanly before an agent grounds on it, and report its always-33 score. The pre-flight trust check: never build on a broken context layer.',
          annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Project directory to check. Defaults to the current working directory.' },
            },
          }
        },
        {
          name: 'faf_sync',
          description: 'Sync project.faf into your AI context files: the ones that exist (CLAUDE.md, .cursorrules, .windsurfrules, .clinerules), or CLAUDE.md when there are none (target: all writes every one). Non-destructive: puts a structured .faf block at the top and keeps your own text; a file faf cannot safely write (not UTF-8, a link out of the project) is left unchanged and named in the reply. One way: never writes project.faf.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              target: {
                type: 'string',
                enum: ['auto', '.clinerules', '.cursorrules', '.windsurfrules', 'CLAUDE.md', 'all'],
                description: 'auto (default): the context files that already exist, or CLAUDE.md when there are none; a single file; or all'
              }
            },
          }
        },
        {
          name: 'faf_bi_sync',
          description: 'Old name, kept callable; use faf_sync. One way: writes CLAUDE.md (or, with target, .cursorrules, .windsurfrules, .clinerules) from project.faf. Never writes project.faf.',
          inputSchema: {
            type: 'object',
            properties: {
              auto: { type: 'boolean', description: 'Enable automatic synchronization' },
              watch: { type: 'boolean', description: 'Start real-time file watching for changes' },
              force: { type: 'boolean', description: 'Force overwrite conflicting changes' },
              target: {
                type: 'string',
                enum: ['auto', '.clinerules', '.cursorrules', '.windsurfrules', 'CLAUDE.md', 'all'],
                description: 'Sync target: auto (detect existing), specific platform, or all'
              }
            },
          }
        },
        {
          name: 'faf_clear',
          description: 'Clear caches, temporary files, and reset FAF state for a fresh start',
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              cache: { type: 'boolean', description: 'Clear trust cache only' },
              todos: { type: 'boolean', description: 'Clear todo lists only' },
              backups: { type: 'boolean', description: 'Clear backup files only' },
              all: { type: 'boolean', description: 'Clear everything (default)' }
            },
          }
        },
        {
          name: 'faf_debug',
          description: 'Debug grok-faf-mcp environment - show working directory, permissions, and FAF CLI status',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {},
          }
        },
        {
          name: 'faf_read',
          description: 'Read a file within the project root (cwd / FAF_ALLOWED_ROOTS). Paths that escape the project are refused.',
          annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'File path within the project root. Paths outside it (e.g. /etc, ~/.ssh) are refused.'
              }
            },
            required: ['path'],
          }
        },
        {
          name: 'faf_write',
          description: FAF_WRITE_DESCRIPTION,
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
          inputSchema: FAF_WRITE_INPUT_SCHEMA
        },
        {
          name: 'faf_list',
          description: 'List directories and discover projects with project.faf files - Essential for FAF discovery workflow',
          annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'Directory path to list (e.g., ~/Projects, /Users/username/Projects)'
              },
              filter: {
                type: 'string',
                enum: ['faf', 'dirs', 'all'],
                description: 'Filter: "faf" (only dirs with project.faf), "dirs" (all directories), "all" (dirs and files). Default: "dirs"'
              },
              depth: {
                type: 'number',
                enum: [1, 2],
                description: 'Directory depth to scan: 1 (immediate children) or 2 (one level deeper). Default: 1'
              },
              showHidden: {
                type: 'boolean',
                description: 'Show hidden files/directories (starting with .). Default: false'
              }
            },
            required: ['path'],
          }
        },
        // faf_chat — DEPRECATED, un-advertised. The host IS the chat (Claude Code /
        // Grok CLI / Desktop); a chat-shim tool is redundant. Dispatch keeps a
        // deprecation stub (below) for anyone still wired. Fleet sweep then full retire.
        {
          name: 'faf_friday',
          description: 'Friday features — Chrome Extension detection, fuzzy matching',
          inputSchema: {
            type: 'object',
            properties: {
              test: {
                type: 'string',
                description: 'Test fuzzy matching with typos like "raect" or "chr ext"'
              }
            },
          }
        },
        {
          name: 'faf_guide',
          description: 'FAF MCP usage guide for Claude Desktop - Projects convention, path resolution, and UX patterns',
          inputSchema: {
            type: 'object',
            properties: {},
          }
        },
        // RAG Tools - LAZY-RAG Cache + xAI Collections
        {
          name: 'rag_query',
          description: 'Ask a question with RAG-enhanced context from xAI Collections. Uses LAZY-RAG cache for 100,000x speedup on repeated queries.',
          annotations: { readOnlyHint: true, openWorldHint: true },
          inputSchema: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'Question to ask' }
            },
            required: ['question']
          }
        },
        {
          name: 'rag_cache_stats',
          description: 'Get LAZY-RAG cache statistics - hits, misses, hit rate, cache size',
          annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {}
          }
        },
        {
          name: 'rag_cache_clear',
          description: 'Clear the LAZY-RAG cache — drop all cached retrievals so the next rag_query rebuilds from source. Use when the underlying context has changed and you want fresh results instead of cached ones.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {}
          }
        }
      ] as Tool[];

    // Glama Core-tier gate. Default surface = the Grok value (CORE_TOOLS); the
    // retired claude-port leftovers are never advertised; FAF_TOOLS=all (or
    // FAF_EXTENDED=1) adds the low-level utilities. callTool keeps every case.
    const showAll = process.env.FAF_TOOLS === 'all' || process.env.FAF_EXTENDED === '1';
    const showFrc = frcEnabled(); // Phase III module — off by default
    const visible = allTools.filter(
      (t) => !RETIRED_TOOLS.has(t.name) && (!FRC_TOOLS.has(t.name) || showFrc),
    );
    return {
      tools: showAll
        ? visible
        : visible.filter((t) => CORE_TOOLS.has(t.name) || (showFrc && FRC_TOOLS.has(t.name))),
    };
  }

  async callTool(name: string, args: any): Promise<CallToolResult> {
    // Input validation
    if (!name || typeof name !== 'string') {
      throw new Error('Tool name must be a non-empty string');
    }
    
    switch (name) {
      case 'faf_status':
        return await this.handleFafStatus(args);
      case 'faf_score':
        return await this.handleFafScore(args);
      case 'faf_gate':
        return await this.handleFafGate(args);
      case 'faf_section':
        return await this.handleFafSection(args);
      case 'faf_memory':
        return await this.handleFafMemory(args);
      case 'refresh_faf':
        return await this.handleFafRefresh(args);
      case 'refresh_fafm':
        return await this.handleFafmRefresh(args);
      case 'refresh_blend':
        return await this.handleRefreshBlend(args);
      case 'faf_orchestrate_recommendation':
        return await this.handleOrchestrateRecommendation(args);
      case 'faf_get_orchestration_policy':
        return await this.handleGetOrchestrationPolicy(args);
      case 'faf_init':
        return await this.handleFafInit(args);
      case 'faf_trust':
        return await this.handleFafTrust(args);
      case 'faf_sync':
        return await this.handleFafSync(args);
      case 'faf_enhance':
        return this.removedFafEnhance();
      case 'faf_bi_sync':
        return await this.handleFafBiSync(args);
      case 'faf_clear':
        return await this.handleFafClear(args);
      case 'faf_debug':
        return await this.handleFafDebug(args);
      case 'faf_about':
        return await this.handleFafAbout(args);
      case 'faf_what':
        return await this.handleFafWhat(args);
      case 'faf_read':
        return await fileHandlers.faf_read(args);
      case 'faf_chat':
        return await this.handleFafChat(args);
      case 'faf_friday':
        return await this.handleFafFriday(args);
      case 'faf_write':
        return await fileHandlers.faf_write(args);
      case 'faf_list':
        return await this.handleFafList(args);
      case 'faf_guide':
        return await this.handleFafGuide(args);
      // RAG Tools
      case 'rag_query':
        return await this.handleRagQuery(args);
      case 'rag_cache_stats':
        return await this.handleRagCacheStats(args);
      case 'rag_cache_clear':
        return await this.handleRagCacheClear(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }
  
  private async handleFafStatus(_args: any): Promise<CallToolResult> {  // ✅ FIXED: Prefixed unused args
    // Native implementation - no CLI needed!
    //
    // cwd = the LIVE shell cwd, not `this.engineAdapter.getWorkingDirectory()`.
    // Same pattern as `handleFafRefresh` (#104) + the orchestrator + refresh_fafm:
    // the engine adapter anchors to whatever findBestWorkingDirectory() resolved
    // at server-construction time (often `~/Projects` regardless of where the
    // user actually is). For a tool whose contract is "report the status of the
    // user's project," reading the user's shell cwd is the right truth.
    const cwd = process.cwd();

    try {
      const fafResult = await findFafFile(cwd);

      if (!fafResult) {
        return {
          content: [{
            type: 'text',
            text: `🤖 Claude FAF Project Status:\n\n❌ No FAF file found in ${cwd}\n💡 Run faf_init to create project.faf`
          }]
        };
      }

      const fafContent = fs.readFileSync(fafResult.path, 'utf-8');
      const lines = fafContent.split('\n').slice(0, 20);

      return {
        content: [{
          type: 'text',
          text: `🤖 Claude FAF Project Status:\n\n✅ ${fafResult.filename} found in ${cwd}\n\nContent preview:\n${lines.join('\n')}`
        }]
      };
    } catch (error: any) {
      return {
        content: [{
          type: 'text',
          text: `🤖 Claude FAF Project Status:\n\n❌ Error: ${error.message}`
        }],
        isError: true
      };
    }
  }

  /**
   * Resolve a caller-supplied `path` argument to a confined target.
   * Throws PathConfinementError when the path escapes the allowed roots or
   * points at a non-`.faf` file (see utils/safe-path.ts). No explicit path =
   * the live process cwd (trusted, not confined).
   */
  private resolveConfinedTarget(explicitPath?: string): { cwd: string; fafPathOverride?: string } {
    if (!explicitPath) {
      return { cwd: process.cwd() };
    }
    const resolved = confinePath(explicitPath);
    let cwd: string;
    let fafPathOverride: string | undefined;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      fafPathOverride = resolved;
      cwd = path.dirname(resolved);
    } else {
      cwd = resolved;
    }
    if (fs.existsSync(cwd)) {
      this.engineAdapter.setWorkingDirectory(cwd);
    }
    return { cwd, fafPathOverride };
  }

  /** Uniform tool response for a denied/confined path. */
  private pathDeniedResult(err: PathConfinementError): CallToolResult {
    return {
      content: [
        {
          type: 'text',
          text: `PATH DENIED\n\n${err.message}`,
        },
      ],
      isError: true,
    };
  }

  private async handleFafScore(args: any): Promise<CallToolResult> {
    // v1.4.1: single-sourced from faf-cli's real scorer — the same number
    // `faf score` (CLI) emits. The legacy file-presence pseudo-score
    // (40 + 30 + 15 + 14, capped at 100) is dead. Headline format carries
    // both `FAF SCORE: <n>/100` AND `(<n>%)` so the AERO parity regex AND
    // any consumer scanning for the legacy `\d+%` form continue to match.
    // Invalid/unreadable .faf paths return an honest `0/100 (0%)` with a
    // diagnostic — no fake numbers, no crash.
    //
    // grok-faf-mcp surgery context: this is "port-then-wire" (Case B per
    // AERO Phase 2). Sibling faf-mcp had ChampionshipToolHandler exists-but-
    // unwired (Case A, just rewire); grok doesn't have it wired into the
    // live server at all, so we bring the WIRING into FafToolHandler here.
    // Mirrors faf-mcp 2.1.1's handleFafScore body verbatim.

    // Honour args.path when provided (AERO fixtures pass it explicitly).
    // No-path fallback = LIVE shell cwd, not the engine adapter's frozen anchor.
    // Same fix pattern as `handleFafRefresh` (#104) + the orchestrator + refresh_fafm:
    // the engine adapter caches whatever findBestWorkingDirectory() resolved at
    // server-construction time (often `~/Projects` regardless of where the user
    // actually is), causing `faf_score` with no path to score the wrong project.
    let cwd: string;
    try {
      ({ cwd } = this.resolveConfinedTarget(args?.path));
    } catch (err) {
      if (err instanceof PathConfinementError) return this.pathDeniedResult(err);
      throw err;
    }

    const { findFafFile: cliFindFafFile, readFafRaw, scoreFafYaml, getNextTier } = await fafCli;

    const fafPath = cliFindFafFile(cwd);
    if (!fafPath) {
      return {
        content: [
          {
            type: 'text',
            text:
              `FAF SCORE: 0/100 (0%)  ♡ no .faf\n\n` +
              `No \`.faf\` found in \`${cwd}\`.\n` +
              `Run \`faf_init\` to create one — then \`faf_score\` reports the real score.`,
          },
        ],
      };
    }

    // Strip ANSI from tier indicator (faf-cli emits colored glyphs).
    // eslint-disable-next-line no-control-regex
    const strip = (s: string): string => s.replace(/\[[0-9;]*m/g, '').trim();

    let raw: string;
    try {
      raw = readFafRaw(fafPath);
    } catch (error: any) {
      return {
        content: [
          {
            type: 'text',
            text:
              `FAF SCORE: 0/100 (0%)  ○ UNREADABLE\n\n` +
              `Could not read \`${fafPath}\`: ${error?.message ?? String(error)}`,
          },
        ],
        isError: true,
      };
    }

    let result: ReturnType<Awaited<typeof fafCli>['scoreFafYaml']>;
    try {
      result = scoreFafYaml(raw);
    } catch (error: any) {
      // Invalid .faf content (malformed YAML, etc.) — honest 0 score with a
      // diagnostic, not a fake number. The output still carries `0%` so
      // downstream regex matchers like `/\d+%/` find a percentage token.
      return {
        content: [
          {
            type: 'text',
            text:
              `FAF SCORE: 0/100 (0%)  ○ INVALID\n\n` +
              `\`${fafPath}\` couldn't be parsed as a valid .faf YAML:\n` +
              `  ${error?.message ?? String(error)}\n\n` +
              `Re-run \`faf_init\` to regenerate a valid file.`,
          },
        ],
        isError: true,
      };
    }

    const score = result.score;
    const tierDisplay = strip(result.tier.indicator);
    const next = getNextTier(score);
    const nextTierDisplay = next ? `${strip(next.indicator)} (${next.threshold}%)` : null;

    // Progress bar — same width/style as the championship handler.
    const barWidth = 24;
    const filled = Math.max(0, Math.min(barWidth, Math.round((score / 100) * barWidth)));
    const progressBar = '█'.repeat(filled) + '░'.repeat(barWidth - filled);

    // Headline carries both `/100` AND `(%)` so multiple matchers stay happy.
    let output =
      `FAF SCORE: ${score}/100 (${score}%)  ${tierDisplay}\n` +
      `${progressBar} ${score}%\n` +
      `${result.populated}/${result.active} slots populated` +
      (nextTierDisplay ? `  ·  next: ${nextTierDisplay}` : '  ·  top tier') +
      `\n\n` +
      `Scored by faf-cli — the same context your AI reads.`;

    if (args?.details) {
      const populatedSlots = Object.entries(result.slots)
        .filter(([, state]) => state === 'populated')
        .map(([slot]) => slot);
      const emptySlots = Object.entries(result.slots)
        .filter(([, state]) => state === 'empty')
        .map(([slot]) => slot);
      const ignoredSlots = Object.entries(result.slots)
        .filter(([, state]) => state === 'slotignored')
        .map(([slot]) => slot);

      output += `\n\n--- Slot breakdown ---\n`;
      output += `Populated (${populatedSlots.length}): ${populatedSlots.join(', ') || '(none)'}\n`;
      output += `Empty (${emptySlots.length}): ${emptySlots.join(', ') || '(none)'}\n`;
      output += `Ignored (${ignoredSlots.length}): ${ignoredSlots.join(', ') || '(none)'}`;
      if (score < 100 && emptySlots.length > 0) {
        output += `\n\nTip: fill empty slots or mark them \`slotignored\` to climb tiers. Slot-by-slot detail: \`faf score\` (CLI).`;
      }
    }

    return {
      content: [
        {
          type: 'text',
          text: output,
        },
      ],
    };
  }

  /**
   * `faf_gate` — Phase III (FRC): the pre-promotion QUALITY GATE.
   *
   * Scores + sizes the live `.faf` and returns a deterministic promote/hold
   * verdict BEFORE anything is promoted to a Grok Collection. Reuses the
   * SINGLE-SOURCE faf-cli scorer (scoring is NEVER reimplemented) + the in-repo
   * token estimate; makes NO Collections call. "Better candidates for
   * Collections, not better search." Promote IFF score ≥ min_score AND
   * tokens ≤ max_tokens; on hold, returns the actionable gaps.
   */
  async handleFafGate(args: any): Promise<CallToolResult> {
    let cwd: string;
    try {
      ({ cwd } = this.resolveConfinedTarget(args?.path));
    } catch (err) {
      if (err instanceof PathConfinementError) return this.pathDeniedResult(err);
      throw err;
    }

    const { findFafFile: cliFindFafFile, readFafRaw, scoreFafYaml } = await fafCli;

    const fafPath = cliFindFafFile(cwd);
    if (!fafPath) {
      return {
        content: [{
          type: 'text',
          text:
            `FAF GATE: HOLD — no .faf\n\n` +
            `No \`.faf\` found in \`${cwd}\`. Run \`faf_init\` first — there's nothing to promote yet.`,
        }],
      };
    }

    let raw: string;
    try {
      raw = readFafRaw(fafPath);
    } catch (error: any) {
      return {
        content: [{
          type: 'text',
          text: `FAF GATE: HOLD — unreadable\n\nCould not read \`${fafPath}\`: ${error?.message ?? String(error)}`,
        }],
        isError: true,
      };
    }

    let result: ReturnType<Awaited<typeof fafCli>['scoreFafYaml']>;
    try {
      result = scoreFafYaml(raw);
    } catch (error: any) {
      return {
        content: [{
          type: 'text',
          text: `FAF GATE: HOLD — invalid\n\n\`${fafPath}\` is not valid .faf YAML: ${error?.message ?? String(error)}`,
        }],
        isError: true,
      };
    }

    const emptySlots = Object.entries(result.slots)
      .filter(([, state]) => state === 'empty')
      .map(([slot]) => slot);
    const tokens = await estimateTokens(raw);

    const policy: { minScore?: number; maxTokens?: number } = {};
    if (typeof args?.min_score === 'number') policy.minScore = args.min_score;
    if (typeof args?.max_tokens === 'number') policy.maxTokens = args.max_tokens;

    const gate = evaluateGate({ score: result.score, tokens, emptySlots, policy });

    const badge = gate.verdict === 'promote' ? 'PROMOTE ✅' : 'HOLD ⛔';
    let output =
      `FAF GATE: ${badge}\n` +
      `score ${gate.score}/100  ·  ~${gate.tokens} tokens  ·  policy: score >= ${gate.policy.minScore}, tokens <= ${gate.policy.maxTokens}\n\n`;
    output += gate.verdict === 'promote'
      ? `Eligible for a Grok Collection — quality context worth promoting.`
      : `Held — fix before promoting:\n${gate.reasons.map((r) => `  - ${r}`).join('\n')}`;

    this.recordFrcUsage(cwd, 'faf_gate', { verdict: gate.verdict, score: gate.score, tokens: gate.tokens });
    return { content: [{ type: 'text', text: output }] };
  }

  /**
   * `faf_section` — Phase III (FRC): STRUCTURE-AWARE retrieval.
   *
   * Returns an EXACT, WHOLE `.faf` section by dotted path — structure and
   * relationships preserved. The deterministic complement to Collections' blind
   * ~1024-token chunking (which flattens a `.faf` at scale, the answer to OBS-6).
   * Omit `section` to list every available path. No LLM, no Collections call:
   * parse → resolve path → return the whole subtree as YAML. The retrieval
   * RANKING / weighted depth is the private engine and lives elsewhere.
   */
  async handleFafSection(args: any): Promise<CallToolResult> {
    let cwd: string;
    try {
      ({ cwd } = this.resolveConfinedTarget(args?.path));
    } catch (err) {
      if (err instanceof PathConfinementError) return this.pathDeniedResult(err);
      throw err;
    }

    const { findFafFile: cliFindFafFile, readFafRaw } = await fafCli;

    const fafPath = cliFindFafFile(cwd);
    if (!fafPath) {
      return {
        content: [{
          type: 'text',
          text: `FAF SECTION: no .faf\n\nNo \`.faf\` found in \`${cwd}\`. Run \`faf_init\` first.`,
        }],
      };
    }

    let raw: string;
    try {
      raw = readFafRaw(fafPath);
    } catch (error: any) {
      return {
        content: [{ type: 'text', text: `FAF SECTION: unreadable\n\nCould not read \`${fafPath}\`: ${error?.message ?? String(error)}` }],
        isError: true,
      };
    }

    let faf: Record<string, unknown>;
    try {
      faf = parseFaf(raw);
    } catch (error: any) {
      return {
        content: [{ type: 'text', text: `FAF SECTION: invalid\n\n\`${fafPath}\` is not valid .faf YAML: ${error?.message ?? String(error)}` }],
        isError: true,
      };
    }

    const requested: string | undefined =
      typeof args?.section === 'string' && args.section.trim() ? args.section.trim() : undefined;

    // No section → list every available path (discover before you get).
    if (!requested) {
      const paths = listSections(faf);
      this.recordFrcUsage(cwd, 'faf_section', { listed: paths.length });
      return {
        content: [{
          type: 'text',
          text:
            `FAF SECTION: ${paths.length} paths in \`${fafPath}\`\n\n` +
            paths.map((p) => `  - ${p}`).join('\n') +
            `\n\nRetrieve one whole, exact: faf_section { section: "stack" }`,
        }],
      };
    }

    const result = getSection(faf, requested);
    if (!result.found) {
      const paths = listSections(faf);
      this.recordFrcUsage(cwd, 'faf_section', { found: false, section: requested });
      return {
        content: [{
          type: 'text',
          text:
            `FAF SECTION: not found — "${requested}"\n\n` +
            `No such path. Available:\n` +
            paths.map((p) => `  - ${p}`).join('\n'),
        }],
      };
    }

    const kind = result.isBranch ? 'section' : 'leaf';
    this.recordFrcUsage(cwd, 'faf_section', { found: true, section: result.path, kind });
    return {
      content: [{
        type: 'text',
        text:
          `FAF SECTION: "${result.path}" (${kind}, structure preserved)\n\n` +
          '```yaml\n' + result.yaml + '\n```',
      }],
    };
  }

  /**
   * `faf_memory` — Phase III (FRC): STRUCTURED PORTABLE MEMORY.
   *
   * Query the durable `.fafm` model (decisions/invariants/conventions/WHY) by
   * type/tag/priority/text — the structured upgrade to the hand-maintained
   * GROK.md/AGENTS.md (the wedge Grok named). Omit filters → a structured
   * summary. ⚠️ `.fafm` is NOT scored: this SELECTS facts (provenance intact),
   * it never grades them. Read-only; complements refresh_fafm/recall.
   */
  async handleFafMemory(args: any): Promise<CallToolResult> {
    // Memory tools follow the LIVE shell cwd (cf. handleFafmRefresh), not the
    // construction-time project anchor.
    const cwd = process.cwd();
    const soul: string =
      typeof args?.soul === 'string' && args.soul.length > 0 ? args.soul : 'default';

    // Resolve the .fafm file for the requested soul.
    let fafmPath: string | null = null;
    try {
      if (soul === 'default') {
        const primary = path.join(cwd, 'soul.fafm');
        if (fs.existsSync(primary)) fafmPath = primary;
        else {
          const all = fs.readdirSync(cwd).filter((f) => f.endsWith('.fafm'));
          fafmPath = all.length ? path.join(cwd, all[0]) : null;
        }
      } else {
        const named = path.join(cwd, `${soul}.fafm`);
        fafmPath = fs.existsSync(named) ? named : null;
      }
    } catch {
      fafmPath = null;
    }

    if (!fafmPath) {
      return {
        content: [{
          type: 'text',
          text: `FAF MEMORY: no .fafm\n\nNo \`.fafm\` for soul "${soul}" in \`${cwd}\`. Etch memory first (\`etch\`).`,
        }],
      };
    }

    let fafm;
    try {
      fafm = parseFafm(fs.readFileSync(fafmPath, 'utf8'));
    } catch (error: any) {
      return {
        content: [{ type: 'text', text: `FAF MEMORY: invalid\n\n\`${fafmPath}\` is not valid .fafm YAML: ${error?.message ?? String(error)}` }],
        isError: true,
      };
    }

    const selector = {
      type: typeof args?.type === 'string' ? args.type : undefined,
      tag: typeof args?.tag === 'string' ? args.tag : undefined,
      priority: typeof args?.priority === 'string' ? args.priority : undefined,
      query: typeof args?.query === 'string' ? args.query : undefined,
    };
    const hasFilter = Object.values(selector).some((v) => v !== undefined);

    // No filter → structured summary (counts + tag vocabulary + index).
    if (!hasFilter) {
      const s = summarizeMemory(fafm);
      const byType = Object.entries(s.byType).map(([k, n]) => `${k}:${n}`).join('  ');
      const byPrio = Object.entries(s.byPriority).map(([k, n]) => `${k}:${n}`).join('  ');
      this.recordFrcUsage(cwd, 'faf_memory', { summary: s.totalFacts });
      return {
        content: [{
          type: 'text',
          text:
            `FAF MEMORY: ${s.totalFacts} facts in \`${path.basename(fafmPath)}\` (not scored — durable model)\n` +
            `by type: ${byType}\nby priority: ${byPrio}\n` +
            `tags: ${s.tags.join(', ')}\n\n` +
            `index:\n${s.index.map((i) => `  - ${i}`).join('\n')}\n\n` +
            `Query one: faf_memory { type: "feedback" } · { tag: "doctrine" } · { query: "scoring" }`,
        }],
      };
    }

    const limit = typeof args?.limit === 'number' && args.limit > 0 ? args.limit : 20;
    const matched = selectFacts(fafm, selector);
    const shown = matched.slice(0, limit);

    const filterDesc = Object.entries(selector)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}="${v}"`)
      .join(', ');

    if (shown.length === 0) {
      this.recordFrcUsage(cwd, 'faf_memory', { matched: 0 });
      return {
        content: [{ type: 'text', text: `FAF MEMORY: 0 facts match (${filterDesc})\n\nTry faf_memory with no filter for the summary + index.` }],
      };
    }

    const render = (f: MemoryFact): string => {
      const meta = [f.type, f.priority].filter(Boolean).join(' · ');
      const tags = f.tags.length ? `  [${f.tags.join(', ')}]` : '';
      const prov = f.verificationStatus ? ` (${f.verificationStatus})` : '';
      return `• ${meta}${prov}${tags}\n  ${f.text.replace(/\s+/g, ' ').trim()}`;
    };

    const more = matched.length > shown.length ? `\n\n…${matched.length - shown.length} more (raise limit)` : '';
    this.recordFrcUsage(cwd, 'faf_memory', { matched: matched.length });
    return {
      content: [{
        type: 'text',
        text:
          `FAF MEMORY: ${matched.length} fact(s) match (${filterDesc}) — not scored, selected\n\n` +
          shown.map(render).join('\n\n') + more,
      }],
    };
  }

  /**
   * `refresh_faf` — re-ground on the live .faf. The explicit re-grounding primitive.
   *
   *   drift → refresh → re-grounded
   *
   * Re-reads the LIVE .faf and re-scores it via the SINGLE-SOURCE faf-cli scorer
   * (the same `fafCli` bridge faf_score uses — scoring is NEVER reimplemented here,
   * per the v1.4.x doctrine). The only new logic is orchestration: drift vs an
   * optional baseline (the agent's last-known score) + emitting the fresh DNA so
   * the agent re-grounds mid-session.
   *
   * MCP ahead of faf-cli by design — consolidates into `faf refresh` later.
   * (.fafb re-compile is the next layer, wired in the faf-cli consolidation.)
   */
  private async handleFafRefresh(args: any): Promise<CallToolResult> {
    // cwd resolution — honour args.path when explicit, else use the LIVE session cwd.
    //
    // Was previously falling back to `this.engineAdapter.getWorkingDirectory()`
    // which anchors to whatever `findBestWorkingDirectory()` resolved at
    // server-construction time (often `~/Projects` regardless of where the
    // user's project actually is). For drift tools that re-ground on the LIVE
    // .faf, the live shell is the right truth — not a frozen anchor.
    //
    // Same fix as refresh_fafm + faf_orchestrate_recommendation got during
    // their PRs (the AERO test tier catches this pattern). For refresh_faf
    // the bug wasn't caught earlier because its existing AERO tests pass
    // `path: tmpDir` explicitly, never exercising the no-path branch.
    //
    // Surfaced by the 1.5 substrate dogfood (2026-05-31): refresh_faf returned
    // 29% RED scoring `~/Projects/project.faf` while the actual grok-faf-mcp
    // project.faf was 🏆 100% TROPHY. Tool-discovery bug, not a .faf quality
    // issue. Substrate caught its own ecosystem's bug.
    let cwd: string;
    try {
      ({ cwd } = this.resolveConfinedTarget(args?.path));
    } catch (err) {
      if (err instanceof PathConfinementError) return this.pathDeniedResult(err);
      throw err;
    }

    const { findFafFile: cliFindFafFile, readFafRaw, scoreFafYaml, getNextTier, getTier } = await fafCli;

    const fafPath = cliFindFafFile(cwd);
    if (!fafPath) {
      return {
        content: [
          {
            type: 'text',
            text:
              `REFRESH — nothing to re-ground\n\n` +
              `No \`.faf\` found in \`${cwd}\`.\n` +
              `Run \`faf_init\` to create one, then \`refresh_faf\` re-grounds on it.`,
          },
        ],
      };
    }

    // Strip ANSI from tier glyphs (faf-cli emits colored indicators).
    // eslint-disable-next-line no-control-regex
    const strip = (s: string): string => s.replace(/\[[0-9;]*m/g, '').trim();

    let raw: string;
    try {
      raw = readFafRaw(fafPath);
    } catch (error: any) {
      return {
        content: [
          { type: 'text', text: `REFRESH — could not read \`${fafPath}\`: ${error?.message ?? String(error)}` },
        ],
        isError: true,
      };
    }

    let result: ReturnType<Awaited<typeof fafCli>['scoreFafYaml']>;
    try {
      result = scoreFafYaml(raw);
    } catch (error: any) {
      return {
        content: [
          { type: 'text', text: `REFRESH — \`${fafPath}\` isn't valid .faf YAML:\n  ${error?.message ?? String(error)}` },
        ],
        isError: true,
      };
    }

    // ZEPH (opt-in since 2.0.0, USE_ZEPH=1): the Zig engine's score. faf-cli's
    // scoreFafYaml (above) is the always-33 score and the fallback; the Zig
    // score is not yet always-33, so ZEPH stays off unless asked for. Under
    // FAF_DEBUG any divergence from the canonical score is logged.
    let score = result.score;
    let engineUsed: 'zeph' | 'canonical' = 'canonical';
    if (zephEnabled()) {
      const z = await zephScore(raw);
      if (z !== null) {
        if (process.env.FAF_DEBUG && z !== result.score) {
          // eslint-disable-next-line no-console
          console.error(`[ZEPH] parity delta on ${fafPath}: zeph=${z} canonical=${result.score}`);
        }
        score = z;
        engineUsed = 'zeph';
      }
    }
    // R11 — observability: which engine answered (stderr only, never stdout/the
    // MCP wire). Gated on FAF_DEBUG so it's silent in normal operation.
    if (process.env.FAF_DEBUG) {
      // eslint-disable-next-line no-console
      console.error(`[ZEPH] engine=${engineUsed} score=${score} ${fafPath}`);
    }
    // The tier follows the number shown: under ZEPH (opt-in) that is ZEPH's score.
    const tierDisplay = strip((engineUsed === 'zeph' ? getTier(score) : result.tier).indicator);
    const next = getNextTier(score);
    const nextLine = next ? `  next: ${strip(next.indicator)} (${next.threshold}%)\n` : '';

    // Drift — orchestration only, no scoring reimplemented. Optional baseline =
    // the agent's last-known score; when present, report the delta.
    const baseline = typeof args?.baseline === 'number' ? args.baseline : null;
    let driftLine: string;
    if (baseline != null) {
      const delta = score - baseline;
      driftLine =
        delta === 0
          ? `  drift: none — steady at ${score}%\n`
          : `  drift: ${baseline}% ${delta > 0 ? '↑' : '↓'} ${score}% (${delta > 0 ? '+' : ''}${delta})\n`;
    } else {
      driftLine = `  re-grounded at ${score}%\n`;
    }

    // Telemetry — append a refresh receipt (the handler write-path, previously
    // library-only). The orchestrator reads these for refresh history, and the
    // ZEPH→default-ON gate depends on real refresh volume. Fire-and-forget:
    // captures every .faf re-ground fire (direct + composed by refresh_blend,
    // which calls this handler) and NEVER breaks the refresh.
    this.recordRefreshFire(cwd, {
      score,
      engine: engineUsed,
      baseline,
      drift: baseline != null ? score - baseline : null,
    });

    return {
      content: [
        {
          type: 'text',
          text:
            `REFRESH — re-grounded on the live .faf\n\n` +
            driftLine +
            `  tier: ${tierDisplay} ${score}%\n` +
            nextLine +
            `\n— fresh DNA (re-grounded context) —\n` +
            raw,
        },
      ],
    };
  }

  /**
   * Append a refresh telemetry receipt — fire-and-forget. THE handler write-path
   * for `.faf-refresh-receipts.json` (was previously library-only; only tests
   * wrote receipts). The orchestrator's read-path (`recent_refresh_fires`) and
   * the ZEPH→default-ON telemetry gate depend on this. Path = the refreshed
   * project's cwd, aligning with the orchestrator's
   * `path.join(cwd, '.faf-refresh-receipts.json')`. `trigger:'manual'` (an
   * explicit MCP invocation), `mode:'blend'` (refresh_faf is the light .faf
   * path). Telemetry MUST NEVER break a refresh — any failure is swallowed.
   */
  private recordRefreshFire(cwd: string, refresh_result: unknown): void {
    try {
      new RefreshReceiptsLog(path.join(cwd, '.faf-refresh-receipts.json')).recordReceipt({
        trigger: 'manual',
        mode: 'blend',
        refresh_result,
      });
    } catch {
      /* telemetry must never break a refresh — swallow */
    }
  }

  /**
   * Append a `.fafm` refresh telemetry receipt — fire-and-forget. THE handler
   * write-path for `.fafm-refresh-receipts.json`, symmetric to `recordRefreshFire`
   * (.faf): PR #132 wired the `.faf` side; this closes the asymmetry so BOTH
   * refresh primitives leave a measurable trail. **NO score** — `.fafm` memories
   * are not scored (the log enforces this). `trigger:'manual'` (explicit MCP
   * invocation); `mode` = delta|verbatim per the actual call. Telemetry MUST NEVER
   * break a refresh — any failure is swallowed.
   */
  private recordFafmRefreshFire(cwd: string, mode: FafmRefreshMode, refresh_result: unknown): void {
    try {
      new FafmRefreshReceiptsLog(path.join(cwd, '.fafm-refresh-receipts.json')).recordReceipt({
        trigger: 'manual',
        mode,
        refresh_result,
      });
    } catch {
      /* telemetry must never break a refresh — swallow */
    }
  }

  /**
   * Append an FRC usage telemetry receipt — fire-and-forget. THE Rail 1
   * write-path for `.frc-usage-receipts.json` (FRC → default-ON promotion rail,
   * cf. how `.faf-refresh-receipts.json` fed the ZEPH flip). Records the per-tool
   * outcome (gate verdict, section hit/miss, memory selection count, rag
   * cache/retrieved) so Rail 2's criteria have real data. Unconditional — fires
   * regardless of `USE_FRC` (we measure the tools wherever they're called; the
   * flag only governs surface visibility). Telemetry MUST NEVER break a tool —
   * any failure is swallowed.
   */
  private recordFrcUsage(cwd: string, tool: FrcTool, outcome: Record<string, unknown>): void {
    try {
      new FrcUsageReceiptsLog(path.join(cwd, '.frc-usage-receipts.json')).recordReceipt({
        tool,
        outcome,
      });
    } catch {
      /* telemetry must never break a tool — swallow */
    }
  }

  /**
   * `refresh_fafm` — re-ground on the live .fafm memory layer. Sibling primitive
   * to `refresh_faf` for accumulated memory (vROM/RAM model).
   *
   * Read-only. Always stamped (hash + version + timestamp). Delta by default,
   * verbatim on flag. NO score field anywhere — validates the format-level
   * doctrine that .fafm memories are not scored.
   *
   * Spec source: Grok-1 consult 2026-05-30 (Round 1 + Round 2 — full JSON Schema
   * + 6-tool coexistence). Voice locked Round 3: "Refresh FAF Memory (.fafm)".
   *
   * File resolution (cwd-relative, project-context style — extendable later):
   *   - `default` → primary: `soul.fafm`; fallback: first `*.fafm` in cwd
   *   - `<name>`  → `<name>.fafm` in cwd
   *   - `all`     → every `*.fafm` in cwd
   *
   * Built for Grok, by request — sibling to `refresh_faf` for the memory layer.
   */
  private async handleFafmRefresh(args: any): Promise<CallToolResult> {
    // refresh_fafm reads cwd-relative .fafm files. Use process.cwd() (the LIVE
    // session cwd) rather than the engineAdapter's construction-time cache —
    // memory tools follow the live shell, not a frozen project anchor.
    const cwd = process.cwd();
    const soul: string =
      typeof args?.soul === 'string' && args.soul.length > 0 ? args.soul : 'default';
    const verbatim: boolean = args?.verbatim === true;
    const since: string | undefined =
      typeof args?.since === 'string' && args.since.length > 0 ? args.since : undefined;

    // Resolve target file(s) for the requested soul.
    const resolveFafmFiles = (soulName: string): string[] => {
      try {
        if (soulName === 'all') {
          return fs
            .readdirSync(cwd)
            .filter((f) => f.endsWith('.fafm'))
            .map((f) => path.join(cwd, f));
        }
        if (soulName === 'default') {
          const primary = path.join(cwd, 'soul.fafm');
          if (fs.existsSync(primary)) return [primary];
          const allFafm = fs.readdirSync(cwd).filter((f) => f.endsWith('.fafm'));
          return allFafm.length ? [path.join(cwd, allFafm[0])] : [];
        }
        const named = path.join(cwd, `${soulName}.fafm`);
        return fs.existsSync(named) ? [named] : [];
      } catch {
        return [];
      }
    };

    const files = resolveFafmFiles(soul);

    if (files.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text:
              `REFRESH FAFM — no soul found\n\n` +
              `Looked for \`${soul === 'default' ? 'soul.fafm' : soul + '.fafm'}\` in \`${cwd}\`.\n` +
              `\`refresh_fafm\` reads the durable .fafm memory layer — etch facts first.`,
          },
        ],
        isError: true,
      };
    }

    // Parse each file. Refuse the whole call on any unreadable / invalid YAML —
    // partial-with-broken-souls would be a silent-drift hazard.
    type ParsedFafm = {
      file: string;
      soul: string;
      version: string;
      facts: any[];
      raw: string;
    };
    const parsed: ParsedFafm[] = [];
    for (const file of files) {
      let raw: string;
      try {
        raw = fs.readFileSync(file, 'utf-8');
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `REFRESH FAFM — could not read \`${file}\`: ${error?.message ?? String(error)}`,
            },
          ],
          isError: true,
        };
      }
      let doc: any;
      try {
        doc = YAML.parse(raw);
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `REFRESH FAFM — \`${file}\` isn't valid YAML:\n  ${error?.message ?? String(error)}`,
            },
          ],
          isError: true,
        };
      }
      const facts: any[] = Array.isArray(doc?.memory?.facts) ? doc.memory.facts : [];
      parsed.push({
        file,
        soul: typeof doc?.namepoint === 'string' ? doc.namepoint : path.basename(file, '.fafm'),
        version: typeof doc?.version === 'string' ? doc.version : '1.0',
        facts,
        raw,
      });
    }

    const populatedCount = parsed.filter((p) => p.facts.length > 0).length;
    const totalFactCount = parsed.reduce((sum, p) => sum + p.facts.length, 0);

    // Time range across all facts (ISO string min/max).
    const timestamps: string[] = parsed.flatMap((p) =>
      p.facts.map((f) => f?.timestamp).filter((t: any): t is string => typeof t === 'string'),
    );
    const timeRange =
      timestamps.length > 0
        ? {
            from: timestamps.reduce((a, b) => (a < b ? a : b)),
            to: timestamps.reduce((a, b) => (a > b ? a : b)),
          }
        : undefined;

    const scope: { souls: string[]; fact_count: number; time_range?: { from: string; to: string } } = {
      souls: parsed.map((p) => p.soul),
      fact_count: totalFactCount,
    };
    if (timeRange) scope.time_range = timeRange;

    const sha256 = (s: string): string =>
      'sha256:' + crypto.createHash('sha256').update(s).digest('hex');
    const nowIso = new Date().toISOString();

    // --- VERBATIM MODE ---
    if (verbatim) {
      const fullYaml =
        parsed.length === 1 ? parsed[0].raw : parsed.map((p) => p.raw).join('\n---\n');
      const hash = sha256(fullYaml);
      const sizeBytes = Buffer.byteLength(fullYaml, 'utf-8');
      const tokenEstimate = await estimateTokens(fullYaml); // slash-tokens (calibrated), not chars/4
      const status: 'restored' | 'partial' =
        parsed.length > 1 && populatedCount < parsed.length ? 'partial' : 'restored';
      const summary =
        `verbatim ${parsed.length === 1 ? 'soul' : parsed.length + ' souls'} — ` +
        `${totalFactCount} facts, ${sizeBytes} bytes`;

      const payload = {
        status,
        stamp: { version: parsed[0].version, hash, timestamp: nowIso },
        scope,
        content: fullYaml,
        summary,
        metadata: { size_bytes: sizeBytes, token_estimate: tokenEstimate },
      };

      // Symmetric telemetry — append a .fafm refresh receipt (NO score). Captures
      // every memory re-ground (direct + composed by refresh_blend). Fire-and-forget.
      this.recordFafmRefreshFire(cwd, 'verbatim', {
        status,
        souls: scope.souls,
        fact_count: scope.fact_count,
        hash,
        version: parsed[0].version,
      });

      return {
        content: [{ type: 'text', text: this.formatFafmRefresh(payload) }],
      };
    }

    // --- DELTA MODE (default) ---
    // Facts are immutable once written (per Grok's spec for the etch tool), so
    // delta carries only `added`. `updated` is reserved in the schema for a
    // future mutation tool — emitted as an empty array now for shape stability.
    const added: any[] = [];
    const updated: any[] = [];
    for (const p of parsed) {
      for (const f of p.facts) {
        const ts = typeof f?.timestamp === 'string' ? f.timestamp : undefined;
        if (since === undefined || (ts !== undefined && ts > since)) {
          added.push({ soul: p.soul, ...f });
        }
      }
    }

    const deltaSize = added.length + updated.length;
    let status: 'restored' | 'partial' | 'no_change';
    if (deltaSize === 0 && since !== undefined) {
      status = 'no_change';
    } else if (parsed.length > 1 && populatedCount < parsed.length) {
      status = 'partial';
    } else {
      status = 'restored';
    }

    // Hash the slice we actually return (Grok's spec: "Content hash of returned
    // memory slice" — not the whole-file hash).
    const deltaYaml = YAML.stringify({ added, updated });
    const hash = sha256(deltaYaml);
    const sizeBytes = Buffer.byteLength(deltaYaml, 'utf-8');
    const tokenEstimate = await estimateTokens(deltaYaml); // slash-tokens (calibrated), not chars/4

    const sinceLabel = since ?? 'epoch';
    const soulLabel = parsed.length === 1 ? parsed[0].soul : `${parsed.length} souls`;
    const summary =
      status === 'no_change'
        ? `no_change — 0 new facts since ${sinceLabel}`
        : `${added.length} fact${added.length === 1 ? '' : 's'} since ${sinceLabel} from ${soulLabel}`;

    const payload = {
      status,
      stamp: { version: parsed[0].version, hash, timestamp: nowIso },
      scope,
      delta: { added, updated },
      summary,
      metadata: { size_bytes: sizeBytes, token_estimate: tokenEstimate },
    };

    // Symmetric telemetry — append a .fafm refresh receipt (NO score). Captures
    // every memory re-ground (direct + composed by refresh_blend). Fire-and-forget.
    this.recordFafmRefreshFire(cwd, 'delta', {
      status,
      souls: scope.souls,
      fact_count: scope.fact_count,
      hash,
      version: parsed[0].version,
    });

    return {
      content: [{ type: 'text', text: this.formatFafmRefresh(payload) }],
    };
  }

  /**
   * Format the `refresh_fafm` payload for the MCP text-content channel.
   * Human-readable header first; full machine payload in a JSON fence below
   * so the agent can parse fields while the human sees a quick read.
   */
  private formatFafmRefresh(payload: {
    status: string;
    stamp: { version: string; hash: string; timestamp: string };
    scope: { souls: string[]; fact_count: number; time_range?: { from: string; to: string } };
    summary: string;
    metadata: { size_bytes: number; token_estimate: number };
    [k: string]: any;
  }): string {
    const header =
      `REFRESH FAFM — ${payload.status}\n\n` +
      `  ${payload.summary}\n` +
      `  stamp: ${payload.stamp.hash} @ ${payload.stamp.timestamp}\n` +
      `  scope: ${payload.scope.souls.join(', ')} (${payload.scope.fact_count} facts)\n` +
      (payload.scope.time_range
        ? `  range: ${payload.scope.time_range.from} → ${payload.scope.time_range.to}\n`
        : '') +
      `  metadata: ${payload.metadata.size_bytes} bytes, ~${payload.metadata.token_estimate} tokens\n`;

    return header + '\n```json\n' + JSON.stringify(payload, null, 2) + '\n```\n';
  }

  /**
   * `refresh_blend` — the baked-in two-intensity refresh (Cmd+R / Cmd+Shift+R
   * analog). Fires BOTH `refresh_faf` + `refresh_fafm` in one call, with
   * intensity per layer matched to drift rate:
   *
   *   - `mode: 'blend'` (default, Cmd+R) → .faf (light) + .fafm (delta)
   *   - `mode: 'nuke'`  (Cmd+Shift+R)    → .faf (light) + .fafm (verbatim)
   *
   * Blend is BAKED IN, NOT a dial. Both
   * layers ALWAYS fire — drift can land on either, you always want signal
   * from both. The mode only affects fafm intensity.
   *
   * Composition logic lives in `src/orchestrator/refresh-blend.ts` as a pure
   * function (`runRefreshBlend`) — this handler is the FS-wired thin shim
   * that binds the orchestrator to the live `handleFafRefresh` +
   * `handleFafmRefresh` methods.
   *
   * Output shape PARITY across modes (spec acceptance): outer envelope is
   * identical (`{ mode, faf, fafm, detected_at }`). fafm internal payload
   * differs (delta vs content) but that's already mutually-exclusive per
   * refresh_fafm's locked spec.
   */
  private async handleRefreshBlend(args: any): Promise<CallToolResult> {
    const mode: RefreshMode = args?.mode === 'nuke' ? 'nuke' : 'blend';

    const result = await runRefreshBlend(
      {
        mode,
        baseline: typeof args?.baseline === 'number' ? args.baseline : undefined,
        path: typeof args?.path === 'string' ? args.path : undefined,
        soul: typeof args?.soul === 'string' ? args.soul : undefined,
        since: typeof args?.since === 'string' ? args.since : undefined,
      },
      {
        refreshFaf: (a) => this.handleFafRefresh(a),
        refreshFafm: (a) => this.handleFafmRefresh(a),
      },
    );

    // Surface as a single text payload — human-readable header + the structured
    // JSON envelope below so callers can parse machine fields while the human
    // reads a quick summary at the top.
    const header =
      `REFRESH BLEND — mode: ${result.mode}\n` +
      `  .faf:  refresh_faf (light) ${result.mode === 'blend' ? '· refresh_fafm (delta)' : '· refresh_fafm (verbatim)'}\n` +
      `  emitted: ${result.detected_at}\n`;

    return {
      content: [
        {
          type: 'text',
          text: header + '\n```json\n' + JSON.stringify(result, null, 2) + '\n```\n',
        },
      ],
    };
  }

  /**
   * `faf_orchestrate_recommendation` — the #10 heavy orchestrator. Composes
   * the full 1.5 substrate (drift detection · contradiction check · repeat-
   * offender · take-a-hint · refresh history) into a structured Recommendation.
   *
   * ADVISORY ONLY — never auto-fires the recommended tool. The agent surfaces
   * the recommendation; the user (or another agent) decides whether to act.
   *
   * Writes a recommendation receipt on every call (auditable trail per the
   * subordinate-not-daemon doctrine — no silent decisions, every analysis
   * emits a record).
   *
   * Full pure-core + FS-shim architecture lives in
   * `src/orchestrator/recommendation.ts`; this handler is the thin MCP
   * wrapper. Tests cover both layers (pure ENGINE tier with fixture state,
   * MCP-surface AERO tier with real SDK Client roundtrip).
   */
  private async handleOrchestrateRecommendation(_args: unknown): Promise<CallToolResult> {
    // Use process.cwd() (the LIVE session cwd) rather than the engineAdapter's
    // construction-time cache — same rationale as refresh_fafm's handler. The
    // orchestrator reads cwd-relative state (.faf, .fafm, receipts logs); the
    // live shell is the right truth, not a frozen project anchor.
    const cwd = process.cwd();
    const recommendation = orchestrate({ cwd });

    const header =
      `ORCHESTRATE — ${recommendation.recommend}${recommendation.mode ? ` (${recommendation.mode})` : ''} · ${recommendation.severity}\n\n` +
      `  ${recommendation.summary}\n` +
      `  reason: ${recommendation.reason}\n` +
      `  signals_run: ${recommendation.hints.signals_run.join(', ') || '(none)'}\n` +
      `  tier: ${recommendation.hints.effective_policy.tier} (${recommendation.hints.effective_policy.source})\n` +
      (recommendation.hints.partial ? `  partial: ${recommendation.hints.partial.length} signal failure(s) — see hints.partial\n` : '');

    return {
      content: [
        {
          type: 'text',
          text: header + '\n```json\n' + JSON.stringify(recommendation, null, 2) + '\n```\n',
        },
      ],
    };
  }

  /**
   * `faf_get_orchestration_policy` — pure introspection of the effective
   * policy without running the orchestrator. Companion to
   * `faf_orchestrate_recommendation`: the orchestrator's `hints.effective_policy`
   * tells the agent what THIS analysis used; this tool tells the agent what
   * the NEXT analysis would use (without paying the analysis cost or writing
   * a receipt).
   *
   * Useful for:
   *   - Debugging unexpected orchestrator behavior ("why was severity 'block'?")
   *   - Pre-flight check before bulk operations ("am I in conservative or aggressive?")
   *   - .faf:orchestration: override verification ("did my edit take effect?")
   *
   * Per Grok-1's Round 2 follow-up. Single-source: wraps the canonical
   * `resolvePolicyFromFaf()` resolver — can never disagree with the orchestrator
   * about what the policy is. Read-only WRT all state.
   */
  private async handleGetOrchestrationPolicy(args: any): Promise<CallToolResult> {
    // Same cwd discipline as the other 1.5 tools (#104 lineage):
    // live process cwd, NOT engineAdapter's construction-time cache.
    let cwd: string;
    let fafPathOverride: string | undefined;
    try {
      ({ cwd, fafPathOverride } = this.resolveConfinedTarget(args?.path));
    } catch (err) {
      if (err instanceof PathConfinementError) return this.pathDeniedResult(err);
      throw err;
    }

    const result = getOrchestrationPolicy({ cwd, fafPath: fafPathOverride });

    const header =
      `POLICY — tier: ${result.policy.tier} (source: ${result.policy.source})\n\n` +
      `  faf_found: ${result.faf_found}\n` +
      (result.faf_path ? `  faf_path:  ${result.faf_path}\n` : '') +
      (result.read_error ? `  read_error: ${result.read_error}\n` : '') +
      `  overrides_applied: ${result.policy.overrides_applied.length === 0 ? '(none)' : result.policy.overrides_applied.join(', ')}\n`;

    return {
      content: [
        {
          type: 'text',
          text: header + '\n```json\n' + JSON.stringify(result, null, 2) + '\n```\n',
        },
      ],
    };
  }

  private async handleFafInit(args: any): Promise<CallToolResult> {
    // Native implementation - creates project.faf with Projects convention!
    try {
      // Determine project path using Projects convention or explicit path
      let targetDir: string;

      // Accept both 'directory' (legacy) and 'path' (new)
      const explicitPath = args?.path || args?.directory;

      if (explicitPath) {
        // User explicit path always wins
        // Expand tilde (~) to home directory
        const expandedPath = explicitPath.startsWith('~')
          ? path.join(os.homedir(), explicitPath.slice(1))
          : explicitPath;
        targetDir = path.resolve(expandedPath);
      } else if (args?.projectName) {
        // Use Projects convention with provided name (~/Projects is created
        // with the project folder, after the checks below)
        const resolution = resolveProjectPath(args.projectName);
        targetDir = resolution.projectPath;
      } else {
        // No projectName arg → init in the user's CURRENT shell cwd, not the
        // engine adapter's frozen anchor. Same fix as `handleFafRefresh` (#104):
        // without this, `faf_init` would silently create the project in whatever
        // dir findBestWorkingDirectory() resolved at server-construction time.
        // Init writing to the wrong dir is high-blast-radius silent drift.
        targetDir = process.cwd();
      }

      // The same folder rules as `faf init` (faf-cli is the source of truth),
      // all checked before any folder is created:
      const refuse = (text: string): CallToolResult => ({
        content: [{ type: 'text', text: `🚀 Grok FAF Initialization:\n\n❌ ${text}` }],
        isError: true,
      });
      // 1. FAF_ALLOWED_ROOTS, when set, is honoured (through symlinks).
      try {
        targetDir = confinePath(targetDir);
      } catch (err) {
        if (err instanceof PathConfinementError) return this.pathDeniedResult(err);
        throw err;
      }
      // 2. Never the home folder or / (faf-cli isNonProjectRoot).
      const { isNonProjectRoot, projectRootProblem } = await fafCli;
      if (isNonProjectRoot(targetDir)) {
        return refuse(`${targetDir} is your home folder or the filesystem root, not a project, so nothing was written. Pass path: the project's folder, e.g. ~/Projects/my-app.`);
      }
      // 3. A new project.faf goes only in a project's root folder (faf-cli
      //    projectRootProblem, 8.16): a new folder outside a git repo is a
      //    root; a subfolder of a repo without its own manifest is not. A file
      //    already there is the user's (force replaces it).
      if (!fs.existsSync(path.join(targetDir, 'project.faf')) && !fs.existsSync(path.join(targetDir, '.faf'))) {
        const problem = projectRootProblem(targetDir);
        if (problem !== null) return refuse(`${problem} Nothing was changed.`);
      }
      // Create the folder when it isn't there: how a new project starts from a
      // host with no `cd`.
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }

      const fafPath = path.join(targetDir, 'project.faf');

      // Check if any FAF file exists and force flag
      const existingFaf = await findFafFile(targetDir);
      if (existingFaf && !args?.force) {
        return {
          content: [{
            type: 'text',
            text: `🚀 Grok FAF Initialization:\n\n⚠️ ${existingFaf.filename} already exists in ${targetDir}\n💡 Use force: true to overwrite`
          }]
        };
      }

      // 2.0.0: faf_init writes project.faf the way `faf init` does — faf-cli's
      // assembleFreshFaf detects the folder, writeFaf writes it (21 slots + the
      // 12 enterprise slotignored markers), scoreFafYaml gives the real
      // always-33 score. The legacy template (no faf_version, `project:` as a
      // string) scored ~0% whatever it claimed.
      const { assembleFreshFaf, writeFaf, readFafRaw, scoreFafYaml, scoreText, suggestIntent, suggestionNote } = await fafCli;
      const fresh = assembleFreshFaf(targetDir) as Record<string, any>;
      writeFaf(fafPath, fresh as any, { replace: args?.force === true });
      const scored = scoreFafYaml(readFafRaw(fafPath));
      const type = fresh.project?.type ? ` (type: ${fresh.project.type})` : '';

      // #190: the goal and six W's are the user's (faf-cli 8.10.0). faf-cli's
      // suggestions from the repo are listed with their source for the user to
      // confirm; nothing here writes them.
      // Grok has no faf_go tool, so faf-cli's pointer at 'faf go' is dropped.
      // Optional: project.faf is already written, so a failure here never
      // turns the reply into an error.
      let suggestionText = '';
      try {
        const suggested = Object.entries(suggestIntent(targetDir, fresh) as Record<string, { value: string; source: string } | undefined>)
          .filter((e): e is [string, { value: string; source: string }] => Boolean(e[1]));
        const note = suggestionNote(targetDir, fresh);
        if (note && suggested.length > 0) {
          const lead = note.replace(/ — confirm (them|it) in 'faf go'$/, '');
          suggestionText = `\n\n${lead}:\n${suggested.map(([slot, s]) => `  • ${slot}: "${s.value}" (from ${s.source})`).join('\n')}\nNot written: ask the user to confirm each one.`;
        }
      } catch {
        suggestionText = '';
      }

      return {
        content: [{
          type: 'text',
          text: `🚀 Grok FAF Initialization:\n\n✅ Created project.faf in ${targetDir}${type}\nScore: ${scoreText(scored)} (always-33)\n💡 faf_score shows every slot; fill the empty ones to reach ✪ 100%.${suggestionText}`
        }]
      };
    } catch (error: any) {
      return {
        content: [{
          type: 'text',
          text: `🚀 Grok FAF Initialization:\n\n❌ Error: ${error.message}`
        }],
        isError: true
      };
    }
  }

  private async handleFafTrust(args: any): Promise<CallToolResult> {
    // 2.0.0: composed from faf-cli in-process — its reader, validateFaf (the
    // checks `faf check` runs) and scoreFafYaml (the always-33 score). It no
    // longer shells out to whatever `faf` is on the PATH, so the answer is the
    // same on every machine.
    let cwd: string;
    try {
      ({ cwd } = this.resolveConfinedTarget(args?.path));
    } catch (err) {
      if (err instanceof PathConfinementError) return this.pathDeniedResult(err);
      throw err;
    }
    const { findFafFile: cliFindFafFile, readFaf, readFafRaw, validateFaf, scoreFafYaml, scoreText } = await fafCli;
    const fafPath = cliFindFafFile(cwd);
    if (!fafPath) {
      return {
        content: [{ type: 'text', text: `🔒 FAF Trust: no .faf found in ${cwd}.\nRun faf_init first, then faf_trust checks it.` }],
        isError: true,
      };
    }
    let raw: string;
    let data: Record<string, unknown>;
    try {
      raw = readFafRaw(fafPath);
      data = readFaf(fafPath) as Record<string, unknown>;
    } catch (error: any) {
      return {
        content: [{ type: 'text', text: `🔒 FAF Trust: faf-cli could not read ${fafPath} as a .faf: ${error?.message ?? String(error)}` }],
        isError: true,
      };
    }
    const validation = validateFaf(data);
    if (!validation.valid) {
      return {
        content: [{
          type: 'text',
          text: `🔒 FAF Trust: ${fafPath} does not pass faf-cli's checks:\n${validation.errors.map((e: string) => `  • ${e}`).join('\n')}\nfaf_init writes a valid project.faf; faf_score shows the slots.`,
        }],
        isError: true,
      };
    }
    let result: ReturnType<Awaited<typeof fafCli>['scoreFafYaml']>;
    try {
      result = scoreFafYaml(raw);
    } catch (error: any) {
      return {
        content: [{ type: 'text', text: `🔒 FAF Trust: faf-cli's scorer could not read ${fafPath}: ${error?.message ?? String(error)}` }],
        isError: true,
      };
    }
    return {
      content: [{
        type: 'text',
        text: `🔒 FAF Trust: ${fafPath}\n✅ Well-formed — passes faf-cli's checks.\nScore: ${scoreText(result)} (always-33, faf-cli's scorer)`,
      }],
    };
  }


  /** faf_sync and its old name faf_bi_sync: write the faf block from project.faf into the context files. */
  private async handleFafSync(args: any): Promise<CallToolResult> {
    return this.handleFafBiSync(args);
  }

  /** Dropped: silent AI rewrite of project.faf. Old clients get the reason, not a write. */
  private removedFafEnhance(): CallToolResult {
    return {
      content: [{
        type: 'text',
        text: 'faf_enhance was removed. AI rewrite of a filled project.faf was a silent DNA clobber. Fill stays on faf-cli: faf auto (sourced from the repo) and faf go (human). Same drop as faf-cli and claude-faf-mcp.'
      }],
      isError: true
    };
  }

  private async handleFafBiSync(args: any): Promise<CallToolResult> {
    const biSyncArgs: string[] = [];

    if (args?.auto) {
      biSyncArgs.push('--auto');
    }
    if (args?.watch) {
      biSyncArgs.push('--watch');
    }
    if (args?.force) {
      biSyncArgs.push('--force');
    }
    if (args?.target) {
      biSyncArgs.push(`--target=${args.target}`);
    }

    const result = await this.engineAdapter.callEngine('bi-sync', biSyncArgs);

    if (!result.success) {
      return {
        content: [{
          type: 'text',
          text: `🔄 FAF Sync (project.faf → context files):\n\nFailed to sync: ${result.error ?? (result.data as SyncReply | undefined)?.message ?? 'unknown reason'}`
        }],
        isError: true
      };
    }

    // The message is written for people: files synced, files refused and why, faf's notes.
    const data = result.data as SyncReply | string | undefined;
    const output = typeof data === 'string'
      ? data
      : data?.message || data?.output || JSON.stringify(data, null, 2);
    const partial = typeof data === 'object' && Array.isArray(data?.refused) && data.refused.length > 0;

    return {
      content: [{
        type: 'text',
        text: `🔄 FAF Sync (project.faf → context files):\n\n${output}`
      }],
      ...(partial ? { isError: true } : {})
    };
  }

  private async handleFafClear(args: any): Promise<CallToolResult> {
    const clearArgs: string[] = [];
    
    if (args?.cache) {
      clearArgs.push('--cache');
    }
    if (args?.todos) {
      clearArgs.push('--todos');
    }
    if (args?.backups) {
      clearArgs.push('--backups');
    }
    if (args?.all || (!args?.cache && !args?.todos && !args?.backups)) {
      clearArgs.push('--all');
    }

    const result = await this.engineAdapter.callEngine('clear', clearArgs);

    if (!result.success) {
      return {
        content: [{
          type: 'text',
          text: `🧹 Claude FAF Clear:\n\nFailed to clear: ${result.error}`
        }],
        isError: true
      };
    }

    const output = typeof result.data === 'string'
      ? result.data
      : result.data?.output || JSON.stringify(result.data, null, 2);

    return {
      content: [{
        type: 'text',
        text: `🧹 Claude FAF Clear:\n\n${output}`
      }]
    };
  }

  private async handleFafAbout(_args: any): Promise<CallToolResult> {  // ✅ FIXED: Prefixed unused args
    // Stop FAFfing about and get the facts!
    const packageInfo = {
      name: 'grok-faf-mcp',
      version: VERSION,
      description: 'grok-faf-mcp — the first MCP for Grok. Persistent project context for xAI/Grok',
      author: 'FAF Team (team@faf.one)',
      website: 'https://faf.one',
      npm: 'https://www.npmjs.com/package/grok-faf-mcp'
    };

    const aboutText = `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🤖 .faf = project DNA for AI
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

WHAT IS .FAF?
• .faf = Foundational AI-context Format
• One file captures your project DNA for any AI
• The dot (.) means it's a file format!

🧡 Trust: Context verified, IANA-registered
⚡️ Speed: Generated in <29ms

Version ${packageInfo.version}

Your project's DNA — persistent context
that survives sessions, tools, and AI systems.

HOW IT WORKS:
1. Drop a file or paste the path
2. Create .faf (Foundational AI-context Format)
3. Ask Claude to sync it into CLAUDE.md
4. You're done⚡

🩵 You just made Claude Happy
🧡⚡️ Persistent context. Zero drift.`;

    return {
      content: [{
        type: 'text',
        text: aboutText
      }]
    };
  }

  private async handleFafWhat(_args: any): Promise<CallToolResult> {  // ✅ FIXED: Prefixed unused args
    const whatText = `.faf = project DNA for AI

WHAT: .faf = Foundational AI-context Format
      (The dot means it's a file format, like .jpg or .pdf)

WHY:  Persistent project context that works across
      Claude, Gemini, Grok, Cursor, and any AI tool.

HOW:  Run 'faf' on any project to create one.
      Run 'faf_score' to check AI-readiness (target: 99%).

REMEMBER: Always use ".faf" with the dot - it's a FORMAT!

🧡⚡️ Persistent context. Zero drift.`;

    return {
      content: [{
        type: 'text',
        text: whatText
      }]
    };
  }

  private async handleFafDebug(_args: any): Promise<CallToolResult> {  // ✅ FIXED: Prefixed unused args
    try {
      const fs = await import('fs');
      const path = await import('path');

      // Debug surfaces BOTH cwd values — process.cwd() (where the user's shell
      // actually is) AND the engine adapter's cached cwd (where the engine is
      // operating). Drift between the two = the bug pattern that bit
      // `handleFafRefresh` (#104) and that the rest of the cwd-cache sweep
      // (handleFafStatus/Score/Init/List) fixes. Debug's job is HONEST
      // diagnosis — silent normalization would defeat the tool's whole purpose.
      const shellCwd = process.cwd();
      const engineCwd = this.engineAdapter.getWorkingDirectory();
      const cwd = shellCwd; // file checks below use shell cwd (the truth source for the user)
      const debugInfo = {
        workingDirectory: shellCwd,
        engineAdapterWorkingDirectory: engineCwd,
        cwdMatch: shellCwd === engineCwd,
        canWrite: false,
        fafCliPath: null as string | null,
        fafVersion: null as string | null,
        permissions: {} as any,
        enginePath: this.engineAdapter.getEnginePath(),
        pathEnv: process.env.PATH?.split(':') || []
      };
      
      // Check write permissions
      try {
        const testFile = path.join(cwd, '.claude-faf-test');
        fs.writeFileSync(testFile, 'test');
        fs.unlinkSync(testFile);
        debugInfo.canWrite = true;
      } catch (error) {
        debugInfo.permissions.writeError = error instanceof Error ? error.message : String(error);
      }
      
      // Check FAF CLI availability using championship auto-detection
      try {
        const cliInfo = this.engineAdapter.getCliInfo();

        if (cliInfo.detected && cliInfo.path) {
          debugInfo.fafCliPath = cliInfo.path;
          debugInfo.fafVersion = cliInfo.version || null;
        } else {
          debugInfo.fafCliPath = null;
          debugInfo.fafVersion = null;
        }
      } catch (error) {
        debugInfo.permissions.fafError = error instanceof Error ? error.message : String(error);
      }
      
      // Check for existing FAF file (v1.2.0: project.faf, *.faf, or .faf)
      const fafResult = await findFafFile(cwd);
      const hasFaf = fafResult !== null;

      const cwdDriftWarn = debugInfo.cwdMatch
        ? ''
        : `⚠️  cwd DRIFT detected — engine adapter is anchored to a different dir
   Engine adapter cwd: ${debugInfo.engineAdapterWorkingDirectory}
   Shell cwd:          ${debugInfo.workingDirectory}
   (The fixed handlers now use shell cwd. Legacy code paths reading from the
   engine adapter may still target the engine's cached anchor.)
`;

      const debugOutput = `🔍 grok-faf-mcp Debug Information:

📂 Shell cwd:        ${debugInfo.workingDirectory}
🧭 Engine adapter cwd: ${debugInfo.engineAdapterWorkingDirectory}${debugInfo.cwdMatch ? '  (✅ match)' : '  (⚠️  drift)'}
${cwdDriftWarn}✏️ Write Permissions: ${debugInfo.canWrite ? '✅ Yes' : '❌ No'}
${debugInfo.permissions.writeError ? `   Error: ${debugInfo.permissions.writeError}\n` : ''}🤖 FAF Engine Path: ${debugInfo.enginePath}
🏎️ FAF CLI Path: ${debugInfo.fafCliPath || '❌ Not found'}
📋 FAF Version: ${debugInfo.fafVersion || 'Unknown'}
${debugInfo.permissions.fafError ? `   FAF Error: ${debugInfo.permissions.fafError}\n` : ''}📄 FAF File: ${hasFaf ? `✅ ${fafResult.filename} exists` : '❌ Not found (run faf_init)'}
🛤️ System PATH: ${debugInfo.pathEnv.slice(0, 3).join(', ')}${debugInfo.pathEnv.length > 3 ? '...' : ''}

💡 Quick Start:
   1. If FAF CLI not found: npm install -g faf-cli
   2. If .faf file missing: use faf_init tool
   3. For empty slots: faf-cli's faf auto (sourced) or faf go (human) — no silent rewrite
`;
      
      return {
        content: [{
          type: 'text',
          text: debugOutput
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: 'text',
          text: `🔍 Claude FAF Debug Failed: ${error instanceof Error ? error.message : String(error)}`
        }],
        isError: true
      };
    }
  }

  private async handleFafChat(_args: any): Promise<CallToolResult> {
    // DEPRECATED: the host (Claude Code / Grok CLI / Desktop) IS the chat — a
    // chat-shim MCP tool is redundant. Un-advertised in listTools; this stub
    // stays so anyone still wired gets a clear signal, not a crash. The old body
    // shelled `faf chat` via the engine subprocess, which dropped the MCP
    // connection (wjttc-bun:449) — removing that shell fixes the flake too.
    return {
      content: [{
        type: 'text',
        text:
          'faf_chat is retired — the host is your chat, just talk here. ' +
          'For FAF: faf_init / faf_score / faf_sync / refresh_faf, or "ask questions" + faf go.',
      }],
    };
  }

  private async handleFafFriday(args: any): Promise<CallToolResult> {
    const { test } = args || {};

    let response = `🎉 **Friday Features in FAF MCP!**\n\n`;
    response += `**Chrome Extension Auto-Detection** | Boosts scores to 90%+ automatically\n`;
    response += `**Universal Fuzzy Matching** | Typo-tolerant: "raect"→"react", "chr ext"→"chrome extension"\n`;
    response += `**Intel-Friday™** | Smart IF statements that add massive value\n\n`;

    if (test) {
      // Test fuzzy matching
      const suggestion = FuzzyDetector.getSuggestion(test);
      const projectType = FuzzyDetector.detectProjectType(test);
      const chromeDetection = FuzzyDetector.detectChromeExtension(test);

      response += `\n**Testing: "${test}"**\n`;

      if (suggestion) {
        response += `✅ Fuzzy Match: "${test}" → "${suggestion}"\n`;
      }

      response += `📦 Project Type Detected: ${projectType}\n`;

      if (chromeDetection.detected) {
        response += `🎯 Chrome Extension Detected! (Confidence: ${chromeDetection.confidence})\n`;
        if (chromeDetection.corrected) {
          response += `   Corrected from: "${test}" → "${chromeDetection.corrected}"\n`;
        }
      }

      // Show what would be auto-filled
      if (chromeDetection.detected && chromeDetection.confidence === 'high') {
        response += `\n**Auto-fill Preview (7 slots for 90%+ score):**\n`;
        const slots = FuzzyDetector.getChromeExtensionSlots();
        for (const [key, value] of Object.entries(slots)) {
          response += `• ${key}: ${value}\n`;
        }
      }
    } else {
      response += `\n💡 Try: \`faf_friday test:"raect"\` or \`faf_friday test:"chr ext"\``;
    }

    return {
      content: [{
        type: 'text',
        text: response
      }]
    };
  }

  private async handleFafGuide(_args: any): Promise<CallToolResult> {
    const guide = `# FAF MCP - Claude Desktop Guide

## Path Convention (CRITICAL)
**Default**: \`~/Projects/[project-name]/project.faf\`

**Project name from:**
1. AI inference (README, files, context)
2. User statement
3. User custom path (always wins)

**Example Flow:**
- User uploads README for "Heritage Club Dubai"
- Infer: \`~/Projects/heritage-club-dubai/project.faf\`
- Confirm: "Creating at ~/Projects/heritage-club-dubai/"

## Real Filesystem Only
- ✅ \`/Users/you/Projects/my-app/\`
- ❌ \`/mnt/user-data/\` (container paths)
- ❌ \`/home/claude/\` (container paths)

## Commands
All work: \`faf init\`, \`faf init new\`, \`faf init --new\`, \`faf init -new\`

**Core:**
- \`faf init\` - create FAF (infer path from context)
- \`faf score\` - show AI-readiness
- \`faf sync\` - synchronize files
- \`faf quick\` - rapid FAF creation

**Extensions:**
- \`new\` - force overwrite existing
- \`full\` - detailed output
- \`bi\` - sync project.faf → CLAUDE.md (one way)

## UX Rules
1. **Don't offer option menus** - just solve it
2. **Infer project name** from context
3. **Suggest Projects path** if ambiguous
4. **User path always wins**
5. **No CLI talk** - you ARE the FAF system

## Quick Patterns

**User uploads README:**
→ Infer project name
→ Create at \`~/Projects/[name]/project.faf\`
→ Confirm location

**User gives path:**
→ Use exactly as provided
→ No validation needed

**No context available:**
→ Ask once: "Project name or path?"
→ Use Projects convention with answer

## Username Detection
- Check \`$HOME\` environment
- Default to \`~/Projects/\` structure
- Works across macOS/Linux/Windows

## Test Your Understanding
❌ "I need more information" (when README uploaded)
❌ "Option 1, Option 2, Option 3..." (option menus)
❌ Creating files in \`/mnt/user-data/\`
✅ "Creating FAF for [project] at ~/Projects/[name]/"
✅ Using context to infer and act
✅ Real filesystem paths only`;

    return {
      content: [{
        type: 'text',
        text: guide
      }]
    };
  }

  private async handleFafList(args: any): Promise<CallToolResult> {
    try {
      const fs = await import('fs');
      const path = await import('path');

      // Parse arguments
      // Path fallback = LIVE shell cwd, not the engine adapter's frozen anchor.
      // Same fix pattern as `handleFafRefresh` (#104) + Status/Score/Init in
      // this PR. List with no path arg should show what the user's shell sees,
      // not what the engine cached at startup.
      const targetPath = args?.path || process.cwd();
      const filter = args?.filter || 'dirs';
      const depth = args?.depth || 1;
      const showHidden = args?.showHidden || false;

      // Expand tilde
      const expandedPath = targetPath.startsWith('~')
        ? path.join(os.homedir(), targetPath.slice(1))
        : targetPath;

      const resolvedPath = path.resolve(expandedPath);

      // Check if directory exists
      if (!fs.existsSync(resolvedPath)) {
        return {
          content: [{
            type: 'text',
            text: `❌ Directory not found: ${resolvedPath}`
          }],
          isError: true
        };
      }

      // Check if it's actually a directory
      const stats = fs.statSync(resolvedPath);
      if (!stats.isDirectory()) {
        return {
          content: [{
            type: 'text',
            text: `❌ Not a directory: ${resolvedPath}`
          }],
          isError: true
        };
      }

      // Scan directory
      const results: Array<{name: string; path: string; hasFaf: boolean; isDir: boolean}> = [];

      const scanDir = (dirPath: string, currentDepth: number) => {
        if (currentDepth > depth) return;

        const entries = fs.readdirSync(dirPath);

        for (const entry of entries) {
          // Skip hidden files unless requested
          if (!showHidden && entry.startsWith('.')) continue;

          const fullPath = path.join(dirPath, entry);
          const entryStats = fs.statSync(fullPath);
          const isDir = entryStats.isDirectory();

          // Check for project.faf
          const hasFaf = isDir && fs.existsSync(path.join(fullPath, 'project.faf'));

          // Apply filter
          if (filter === 'faf' && !hasFaf) continue;
          if (filter === 'dirs' && !isDir) continue;

          results.push({
            name: entry,
            path: fullPath,
            hasFaf,
            isDir
          });

          // Recurse if needed
          if (isDir && currentDepth < depth) {
            scanDir(fullPath, currentDepth + 1);
          }
        }
      };

      scanDir(resolvedPath, 1);

      // Sort: FAF projects first, then alphabetically
      results.sort((a, b) => {
        if (a.hasFaf && !b.hasFaf) return -1;
        if (!a.hasFaf && b.hasFaf) return 1;
        return a.name.localeCompare(b.name);
      });

      // Format output
      let output = `📁 ${resolvedPath}\n\n`;

      if (results.length === 0) {
        output += '(empty)\n';
      } else {
        for (const item of results) {
          // Indent = path-relative depth. Use path.sep + Math.max guard:
          // hardcoded `/` breaks on Windows (paths use `\`), making the
          // subtraction negative → `.repeat(-1)` throws "must be greater than
          // or equal to 0". Surfaced by the cwd-sweep WJTTC test on win-CI.
          const rel = path.relative(resolvedPath, item.path);
          const indent = Math.max(0, rel.split(path.sep).length - 1);
          const prefix = '  '.repeat(indent);
          const icon = item.isDir ? '📁' : '📄';
          const status = item.hasFaf ? '✅ project.faf' : '';

          output += `${prefix}${icon} ${item.name}`;
          if (status) output += ` ${status}`;
          output += '\n';
        }
      }

      output += `\nTotal: ${results.length} items`;
      if (filter === 'faf') {
        const fafCount = results.filter(r => r.hasFaf).length;
        output += ` (${fafCount} with project.faf)`;
      }

      return {
        content: [{
          type: 'text',
          text: output
        }]
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        content: [{
          type: 'text',
          text: `❌ Failed to list directory: ${errorMessage}`
        }],
        isError: true
      };
    }
  }

  // RAG Tool Handlers

  private async handleRagQuery(args: any): Promise<CallToolResult> {
    const { question } = args;

    if (!question) {
      return {
        content: [{
          type: 'text',
          text: '❌ Question is required'
        }],
        isError: true
      };
    }

    try {
      const rag = getRAGIntegrator();

      if (!rag.isConfigured()) {
        return {
          content: [{
            type: 'text',
            text: '❌ XAI_API_KEY not configured. Set the environment variable to enable RAG queries.'
          }],
          isError: true
        };
      }

      const result = await rag.query(question);

      this.recordFrcUsage(process.cwd(), 'rag_query', {
        cached: result.cached,
        retrieved: result.retrieved ?? false,
      });

      const status = result.cached ? '⚡ CACHE HIT' : '🔄 API CALL';
      const elapsed = result.cached
        ? `${(result.elapsed * 1000).toFixed(3)}ms`
        : `${result.elapsed.toFixed(2)}s`;

      return {
        content: [{
          type: 'text',
          text: `${status} (${elapsed})\n\n${result.answer}`
        }]
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        content: [{
          type: 'text',
          text: `❌ RAG Query Failed: ${errorMessage}`
        }],
        isError: true
      };
    }
  }

  private async handleRagCacheStats(_args: any): Promise<CallToolResult> {
    try {
      const rag = getRAGIntegrator();
      const stats = rag.getCacheStats();

      const hitRatePercent = (stats.hitRate * 100).toFixed(1);

      const output = `📊 LAZY-RAG Cache Statistics

📦 Cache Size: ${stats.size} entries
✅ Cache Hits: ${stats.hits}
❌ Cache Misses: ${stats.misses}
📈 Hit Rate: ${hitRatePercent}%
🔌 Enabled: ${stats.enabled ? 'Yes' : 'No'}

${stats.hitRate > 0.5 ? '⚡ Great cache performance!' : stats.size === 0 ? '💡 Cache is empty - queries will populate it' : '📈 Cache warming up...'}`;

      return {
        content: [{
          type: 'text',
          text: output
        }]
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        content: [{
          type: 'text',
          text: `❌ Failed to get cache stats: ${errorMessage}`
        }],
        isError: true
      };
    }
  }

  private async handleRagCacheClear(_args: any): Promise<CallToolResult> {
    try {
      const rag = getRAGIntegrator();
      const result = rag.clearCache();

      return {
        content: [{
          type: 'text',
          text: `🧹 LAZY-RAG Cache Cleared

✅ Cleared ${result.previousSize} cached entries
💡 Next queries will call the API and repopulate the cache`
        }]
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        content: [{
          type: 'text',
          text: `❌ Failed to clear cache: ${errorMessage}`
        }],
        isError: true
      };
    }
  }
}
