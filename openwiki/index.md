# Life Agile — OpenWiki

Life Agile is a self-hosted agile board for a couple or a small group. It plans life tasks in weekly sprints. The UI is Turkish.

## Pages

| Page | Content |
|---|---|
| [requirements.md](requirements.md) | Feature requirements and decisions |
| [architecture.md](architecture.md) | Stack, components, request flow |
| [data-model.md](data-model.md) | SQLite tables and rules |
| [sprint-flow.md](sprint-flow.md) | Sprint lifecycle and the planning wizard |
| [recurring.md](recurring.md) | Recurring task rules and occurrence generation |
| [epics.md](epics.md) | Epics: big goals that group tasks |
| [focus.md](focus.md) | Focus sessions: timer, interruptions, block review, Zaman page |
| [habits.md](habits.md) | Good and bad habits: logs on the calendar, dashboard stats, motivation line |
| [suggest.md](suggest.md) | Category and SP suggestion (vector search + Gemini), category ideas |
| [calendar.md](calendar.md) | Task parts, events, done/missed marks, progress |
| [today.md](today.md) | Bugün page: today's items (list or time view) and tasks to take |
| [realtime.md](realtime.md) | SSE events, presence, activity feed |
| [metrics.md](metrics.md) | Dashboard metric definitions |
| [notifications.md](notifications.md) | Web Push, reminders, scheduled jobs |
| [api.md](api.md) | HTTP API reference |
| [mcp.md](mcp.md) | Token-authenticated MCP server and tool catalog |
| [deploy.md](deploy.md) | Docker install, environment, reverse proxy, backups |

## Rules

- Read the related page before you change code.
- Update the related page in the same commit as an architecture or logic change.
