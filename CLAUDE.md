# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Run the bot manager (starts HTTP server on port 3000)
bun run src/botmanager.ts

# Type-check without running
bunx tsc --noEmit

# Run a single file directly
bun run src/routines/miner.ts
```

No tests exist in this codebase. The runtime is **Bun** — use `bun` not `node` or `npx`.

## Architecture Overview

This is a multi-bot automation manager for the SpaceMolt browser game. It runs bots in parallel, each executing a configurable routine, and exposes a web dashboard for control.

### Core Data Flow

```
botmanager.ts  (entry point, orchestration)
    ↓
Bot (bot.ts)   ← SessionManager (session.ts) ← credentials.json (sessions/<username>/)
    ↓
SpaceMoltAPI (api.ts)  →  https://game.spacemolt.com/api/v1 (and /v2)
    ↑
Routine (src/routines/*.ts)  ← common.ts (shared navigation/docking utilities)
```

**`botmanager.ts`** — Entry point. Discovers bots from `sessions/` directory, starts a `WebServer`, handles web actions (start/stop/add/register/exec), auto-resumes saved assignments on startup.

**`bot.ts`** — The `Bot` class caches game state (credits, fuel, cargo, location, hull) and owns the routine execution loop. Routines are `AsyncGenerator<string>` functions — they `yield` state names and the `Bot.start()` loop advances them with a 2s inter-step delay. Combat notifications are handled here via `handleNotifications()`.

**`api.ts`** — `SpaceMoltAPI` wraps all HTTP calls. Has an in-memory response cache with per-command TTLs and mutation-based invalidation. Handles rate limiting (auto-sleep + retry) and session expiry (auto-reconnect). Supports both v1 (`/api/v1/{command}`) and v2 (`/api/v2/spacemolt_{command}`) endpoints.

**`src/routines/`** — Each file exports one routine function matching the `Routine` type (`(ctx: RoutineContext) => AsyncGenerator<string>`). Routines use `ctx.bot.exec()` for API calls and `ctx.log()` for logging.

**`src/routines/common.ts`** — Shared utilities: `dockAtNearest()`, `refuel()`, `repair()`, `navigateTo()`, `getSystemInfo()`, POI classification helpers. All routines import from here.

**`web/server.ts`** — Bun HTTP + WebSocket server. Serves `web/index.html`, broadcasts bot status updates via WebSocket, persists settings to `data/settings.json` and stats to `data/stats.json`.

**`mapstore.ts`** — Singleton that persists the galaxy map (system connections, POI data, pirate sightings) to `data/map.json`. Provides pathfinding and route discovery.

**`catalogstore.ts`** — Singleton that caches the game's item/ship catalog to `data/catalog.json` (24h TTL). Used by routines for crafting and trade decisions.

**`src/routines/ai.ts`** — Special AI-driven routine using an LLM via `@mariozechner/pi-ai`. The `loop.ts` module manages the agentic turn loop with context compaction and session handoff summarization.

### Persistence Layout

```
sessions/<username>/credentials.json   # bot login credentials
data/settings.json                     # routine settings + bot assignments
data/stats.json                        # per-bot daily stats
data/map.json                          # galaxy map cache
data/catalog.json                      # item/ship catalog cache
data/logs/<username>.log               # per-bot activity logs
```

### Adding a New Routine

1. Create `src/routines/<name>.ts` exporting `export async function* <name>Routine(ctx: RoutineContext): AsyncGenerator<string, void, void>`
2. Register it in `botmanager.ts` in the `ROUTINES` map with a key and display name.

### API Patterns

- Use `bot.exec(command, params)` inside routines (handles errors, notifications, logging).
- Use `api.execute(command, params)` directly only in `api.ts`-level code.
- Game actions (mine, travel, sell, etc.) are rate-limited to 1 per 10s tick — the API layer handles `action_pending` errors automatically.
- v2 commands are prefixed `v2_` (e.g. `v2_get_ship`) or use `facility` with an `action` param.
