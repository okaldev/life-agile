# AGENTS.md — Life Agile project rules

Self-hosted agile board for a couple or a small group (Turkish UI). Public repo: https://github.com/okaldev/life-agile (AGPL-3.0 + commercial license).

## 1. Language
- UI text (visible strings in `web/`) is **Turkish**. Keep UI strings in `web/src/lib/strings.ts` where practical.
- Code, identifiers, comments, logs, commit messages and docs are **English**.
- Writing style: ASD-STE100 (short sentences, active voice).

## 2. Docs (OpenWiki)
- `openwiki/` is the single knowledge source. Start with `openwiki/index.md`.
- Read the related page before a change. Update it in the same commit as an architecture or logic change.

## 3. Git and deploy
- Commit after each meaningful change. Commit only the files you changed.
- Use `scripts/ship.sh -m "feat: ..." file1 file2` (tests + web build + commit + push + wait for the CI deploy + verify). Run it directly; do not delegate it.
- `--no-deploy` commits only. A push to `main` deploys automatically (`.github/workflows/ci.yml` → `scripts/deploy-server.sh`). Maintainer settings live in `deploy.local/` (not in git).
- Never commit personal data: no real names, emails, hosts, IPs or domains. Use `deploy.local/` or `.env` for them.

## 4. Data safety
- Never delete or overwrite the server `data/` directory or `.env`.
- Every new setting needs a default that keeps existing installs working without a `.env` change.
- Database migrations are additive only (`server/src/db/migrations.ts`). Add a new migration; never edit an old one.
  - The one exception is migration 17 (`calendar_items`, a data move the owner approved). It checks itself and rolls back on any failed check. Do not add another data move without the owner's approval.

## 5. Code layout
- Pure logic goes to `server/src/domain/` with unit tests in `server/test/`.
- Server TypeScript must stay "erasable" (Node type stripping): no `enum`, no `namespace`, no parameter properties. Import local files with the `.ts` extension.
- **Workspace visibility:** a record is visible in its own workspace, in a member's personal hub when assigned to or owned by that member, and in sync targets under the same assignee filter as lists. Related IDs and assignees must belong to the record's workspace. SSE events and activity rows go to every workspace that can see the record (own workspace, personal hubs, sync targets), never to the actor's active workspace, and never to fewer. Sprint and week lookups use the exact workspace; legacy `group_id IS NULL` rows must not match a workspace-scoped lookup. For any change to access, visibility, SSE or sprint lookup, test three users: one in two workspaces, one only in each, plus a personal hub and a sync target.
- **MCP parity:** When you add or change a user-facing HTTP route, entity field, or scoping rule (such as `groupId`), update `server/src/mcp/tools.ts`, `server/src/app.ts` (internal MCP router), `server/test/mcp.test.ts`, and `openwiki/mcp.md` in the same commit. Keep MCP in safe mode (no permanent deletes or sprint lifecycle transitions).
- Time zone for all day logic: `APP_TIMEZONE` (default `Europe/Istanbul`), set at boot in `server/src/domain/time.ts`; the web app gets it from `/api/bootstrap`.
