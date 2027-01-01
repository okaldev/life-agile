# MCP Server

Life Agile exposes a Model Context Protocol (MCP) endpoint at `/mcp`. External AI clients (such as Claude Desktop, Cursor, and Antigravity) connect to this endpoint with a personal Bearer token.

## Transport

- Endpoint: `POST /mcp` (Streamable HTTP, stateless JSON-RPC 2.0, protocol version `2025-03-26`).
- `GET /mcp` returns `405 Method Not Allowed`.
- `DELETE /mcp` returns `204 No Content`.
- Supported JSON-RPC methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`.
- Implementation: `server/src/mcp/protocol.ts` and `server/src/mcp/tools.ts` (zero extra dependencies).

## Authentication

Life Agile supports two authentication methods for `/mcp`:

### 1. Personal Bearer tokens (Cursor, Claude Code, Antigravity, VS Code)
- Each user creates personal tokens in Settings (`/ayarlar` -> **MCP Erişimi**).
- Token management uses cookie-authenticated `/api/me/tokens` routes. An MCP token cannot create, list, or revoke tokens.
- A token has the prefix `la_mcp_` plus 32 random bytes (base64url). Only the SHA-256 hash is stored in `api_tokens`.
- Send the token in the `Authorization: Bearer <token>` header on `/mcp`.
- Valid requests update `api_tokens.last_used_at` (at most once per minute) and `users.last_seen_at`.
- MCP tokens only authenticate `/mcp`. They do not authenticate `/api/*` routes.

### 2. OAuth 2.1 with PKCE and Dynamic Client Registration (Gemini, Claude.ai)
- Discovery metadata:
  - `GET /.well-known/oauth-protected-resource` (and `/mcp` suffix)
  - `GET /.well-known/oauth-authorization-server`
  - Unauthenticated `/mcp` responses include `WWW-Authenticate: Bearer realm="life-agile-mcp", resource_metadata="<origin>/.well-known/oauth-protected-resource"`.
- Dynamic Client Registration: `POST /oauth/register` (RFC 7591) registers the client in `oauth_clients`. Leave "OAuth Client ID / Secret" blank in Gemini to use DCR automatically.
- Consent flow: `GET/POST /oauth/authorize` checks the Life Agile session (redirects to `/giris?next=...` if signed out), shows a Turkish consent screen with CSRF protection, and issues a single-use 5-minute PKCE (`S256`) code in `oauth_codes`.
- Token exchange: `POST /oauth/token` verifies PKCE (`S256`) and creates an `api_tokens` row (`<clientName> (OAuth)`). The user sees and can revoke the OAuth connection in Settings -> **MCP Erişimi**.

## Client configuration example

```json
{
  "mcpServers": {
    "life-agile": {
      "url": "https://<your-host>/mcp",
      "headers": {
        "Authorization": "Bearer la_mcp_..."
      }
    }
  }
}
```

## Safe mode, workspace scoping, user scoping, and live sync

- Every MCP tool dispatches through the internal Hono domain router (`server/src/app.ts`).
- Mutations run the same validation, transactions, task history, activity log, partner push hooks, and SSE broadcasts as the web app. Open browser tabs update live.
- **Workspace scoping (`groupId`):** Workspace-scoped tools default to the authenticated user's active workspace (`users.active_group_id`). Call `list_workspaces` to see all workspaces and pass `groupId` on any workspace-scoped tool to target a specific workspace without changing the web UI's active workspace. Non-member `groupId` values return `403 forbidden group`. ID-based tools (such as `get_task`, `update_task`, `add_task_comment`, `get_sprint_report`, `update_epic`, `update_calendar_event`, `log_habit`, `update_birthday`, and `suggest_task_metadata` with `taskId`) enforce the same workspace authorization as HTTP routes and fail with `not found` on records outside the caller's accessible workspaces. `suggest_task_metadata` scopes task history, vector search, epics, external AI prompts, and cache to the visible records of the target view (plus legacy `group_id IS NULL`), and returns category or epic ids valid for that view.
- **Multi-workspace active sprints:** `get_today` and `list_tasks(scope: "active")` use `activeSprintIds` so tasks from synced or aggregated workspaces appear in Personal hub and shared workspaces.
- **User scoping:** User-scoped read tools (`get_today`, `list_tasks`, `list_calendar_items`, `get_habit_stats`, `get_sprint_report`, `get_metrics`, `list_recurring_rules`, `get_focus_stats`) default to the authenticated token owner. Pass `userId` / `assigneeId` to inspect another user, or `allUsers: true` for everyone (where supported).
- **Safe mode:** Excludes permanent deletes (`DELETE` routes), workspace leave/delete, and sprint lifecycle transitions (`planning/start`, `planning/finish`, `planning/cancel`, `planning/schedule`). Task cancellation (`cancelled: true`), habit archiving (`archived: true`), and item status marking (`planned`/`done`/`missed`) remain available.

## Maintenance rule

When you add or change a user-facing HTTP route, entity field, or workspace/user scoping rule, update `server/src/mcp/tools.ts`, the internal MCP router in `server/src/app.ts`, `server/test/mcp.test.ts`, and this page in the same commit.

## Tools (49)

| Group | Tools |
|---|---|
| Workspaces, Overview & Today | `list_workspaces`, `get_overview`, `get_today` |
| Tasks & Backlog | `list_tasks`, `get_task`, `create_task`, `update_task`, `suggest_task_metadata`, `add_task_block`, `update_task_block`, `add_checklist_item`, `update_checklist_item`, `add_task_comment`, `list_comments`, `update_task_comment` |
| Calendar, Availability, Birthdays & Presets | `list_calendar_items`, `create_calendar_event`, `update_calendar_event`, `set_availability`, `list_ordinary_presets`, `list_birthdays`, `create_birthday`, `update_birthday` |
| Habits | `list_habits`, `create_habit`, `update_habit`, `set_habit_member`, `get_habit_stats`, `log_habit`, `update_habit_log` |
| Sprints, Epics, Retro & Metrics | `list_weeks`, `list_sprints`, `get_sprint_report`, `get_metrics`, `list_retro_items`, `add_retro_item`, `list_epics`, `create_epic`, `update_epic` |
| Vision Board | `list_vision_items`, `create_vision_item`, `update_vision_item` |
| Focus Sessions | `get_focus_current`, `get_focus_stats`, `list_focus_range` |
| Recurring & Categories | `list_recurring_rules`, `create_recurring_rule`, `list_categories`, `create_category` |
