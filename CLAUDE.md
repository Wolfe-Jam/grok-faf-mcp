<!-- faf:start -->
<!-- faf: grok-faf-mcp | TypeScript | mcp-stateless | Persistent project context for xAI Grok. The first MCP for Grok — Grok asked for MCP on a URL. -->
<!-- faf: claim=project.faf | family=FAF -->

# CLAUDE.md — grok-faf-mcp

## What This Is

Persistent project context for xAI Grok. The first MCP for Grok — Grok asked for MCP on a URL.

## Stack

- **Language:** TypeScript
- **Backend:** MCP SDK (TS)
- **API:** MCP (stdio + Streamable HTTP)
- **Runtime:** Node.js
- **Hosting:** Cloudflare Workers
- **Build:** TypeScript (tsc)
- **CI/CD:** GitHub Actions

## Context

- **Who:** Developers using xAI Grok with MCP
- **What:** First MCP for Grok — also first FAF MCP online. Persistent AI context via IANA-registered .faf + .fafm.
- **Why:** Every AI session starts from zero. grok-faf-mcp gives Grok persistent project DNA.
- **Where:** npm registry, Cloudflare Workers (mcpaas.live/grok/mcp/v1), MCP Registry (one.faf/grok-faf-mcp)
- **When:** Production since November 2025; built on faf-cli since May 2026
- **How:** bunx grok-faf-mcp (local stdio) or hosted on Cloudflare Workers (mcpaas.live/grok/mcp/v1) — 12 core tools by default (extended set behind FAF_TOOLS=all), Streamable HTTP transport, Mk4 WASM scoring kernel

## Build, test and repo rules

@AGENTS.md

---

*STATUS: SYNC ACTIVE — 2026-12-16T05:16:10.564Z*
<!-- faf:end -->
