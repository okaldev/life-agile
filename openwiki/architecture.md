# Architecture

## Stack

| Layer | Choice | Reason |
|---|---|---|
| UI | Astro (static build) + React islands + Tailwind v4 + shadcn/ui | No server runtime for pages. |
| Drag and drop | `@dnd-kit` | Touch support for phones. |
| Charts | `recharts` | Simple React charts. |
| API | Node 24 + Hono, TypeScript with Node type stripping | One language with the UI. No build step for the server. |
| Database | SQLite through built-in `node:sqlite`, WAL mode | No native module, one file, enough for 2 users. |
| Realtime | Server-Sent Events | One-way stream is enough. Writes use normal HTTP calls. |
| Push | Web Push (VAPID), `web-push` package, service worker | Phone notifications without an app store. |

## Components

```
Browser (PWA)
  Astro pages -> React island <App page="..."> -> api client + SSE client
        |  HTTPS (Cloudflare -> Traefik)
Node process (container life_agile, port 8080)
  Hono app
    /auth/*        password login, setup, invites, Google OAuth, dev login, logout
    /.well-known/* OAuth 2.1 protected resource and authorization server metadata
    /oauth/*       MCP OAuth 2.1 (DCR register, consent authorize, PKCE token exchange)
    /api/*         JSON API (session required)
    /api/events    SSE stream (session required)
    /mcp           Streamable HTTP MCP endpoint (Bearer API token required)
    static         web/dist (session required, except /giris and assets)
  realtime hub     in-memory map of SSE clients, presence
  jobs             1-minute ticker: reminders, daily backup
  db               node:sqlite, migrations at start
data/agile.db      persistent volume
```

## Directory layout

- `server/src/index.ts`: app start (migrations, routes, static, jobs).
- `server/src/db/`: connection, migrations, query helpers.
- `server/src/auth/`: sessions, middleware, Google OAuth, password login, setup and invites (`auth.ts`); scrypt hashing, invite tokens, rate limiter (`password.ts`).
- `server/src/routes/`: one file per resource.
- `server/src/domain/`: pure logic (week math, recurrence, sprint close, metrics). Unit tested.
- `server/src/realtime/`: SSE hub and presence.
- `server/src/jobs/`: scheduler, push sender, backup.
- `shared/types.ts`: DTO types used by server and web.
- `web/src/pages/`: one Astro page per route. Each page mounts the React app with a page name.
- `web/src/components/ui/`: shadcn components. `web/src/components/app/`: app components.
- `web/src/lib/`: API client, store, SSE client, date helpers, Turkish strings.

## Routes (UI)

| Path | Page |
|---|---|
| `/` | Calendar (start page) |
| `/takvim` | Calendar (same page) |
| `/bugun` | Bugün: today as a list or a time view ([today.md](today.md)) |
| `/board` | Board |
| `/backlog` | Backlog |
| `/epikler` | Epics (tab of the Backlog group) |
| `/tekrarlayan` | Tekrarlayanlar: tabs Sorumluluklar (recurring rules), İyi alışkanlıklar, Kötü alışkanlıklar (`?tab=iyi`, `?tab=kotu`) |
| `/planlama` | Planning wizard |
| `/dashboard` | Metrics |
| `/ayarlar` | Settings |
| `/giris` | Login |

### Navigation

- Main navigation (sidebar, mobile bottom bar): Sprint, Backlog, Tekrarlayanlar, Dashboard, Ayarlar.
- Two items open a tab group (`TAB_GROUPS` in `web/src/components/app/WorkTabs.tsx`):
  - **Sprint:** Bugün · Takvim · Board. The planning page belongs to this group.
  - **Backlog:** Backlog · Epikler.
- Each group item opens the view of the group used last on this device (`localStorage` `la.workPage`, `la.backlogPage`; defaults: the calendar, the backlog).
- On the pages of a group the header shows `GroupTabs` in place of the title: the group's views as tabs and a **Sprint planlama** button (green dot while a planning session is open). The Sprint group also has the **Gün** button: a choice between the day wizards (`?gun=sec`, then `?gun=planla|degerlendir`, opened by `WizardHost` in `AppShell.tsx`; see [today.md](today.md#day-wizards)). On narrow screens the buttons show icons only; when the header is too narrow, the tabs scroll and the partner and activity buttons keep their place. Each view keeps its own URL.
- Mobile bottom bar: Sprint, Backlog, Tekrarlayanlar, Dashboard, Menü (Ayarlar, theme, logout).
- Opening the app shows the page used last on this device (`resumeLastPage` in `App.tsx`): when the first page of a browser tab or PWA session is `/`, it goes to `la.lastPage` (the path of the last page). Later visits to `/` in the same session stay on the calendar. The views inside pages keep their own saved choice: `la.todayMode`, `la.calendarPanel`, `la.recurringTab`, `la.backlogSort`, `la.dashUser`, `la.view` (person filter).
- Drag and drop on touch screens: Board and Backlog (`@dnd-kit` touch sensor, press then drag), Bugün time view ([today.md](today.md)), calendar items ([calendar.md](calendar.md)).

Any page takes `?task=<id>` or `?epic=<id>`: the task or epic opens in the detail panel (deep link).

## Detail panel

Tasks, the new-task form, event and habit-log forms and epics open in one detail panel (`web/src/components/app/DetailPanel.tsx`), not in a popup.

| Width | Panel |
|---|---|
| ≥1280 px | A fixed column right of the page: `clamp(28rem, 30vw, 48rem)` (448 px at 1280, 768 px at 2560; `.detail-column` in `global.css`). It opens by growing from zero width (220 ms), so the page slides aside. The page shrinks and stays usable; a click on another item swaps the content without the animation. |
| 768–1279 px | Slides in over the page from the right (200 ms) with a fading dim background; a click on the background closes it. |
| <768 px | Full screen, slides in from the right, with a back arrow. |

- The page stays mounted under the panel, so closing returns to the same scroll place.
- Opening adds one history entry and sets `?task=` / `?epic=`; swapping content replaces it. Close, Escape and the browser back button close the panel.
- The panel is a stack: a task opened from an epic sits on top of it; the back arrow returns to the epic.
- `useTaskDialog()` (`openTask`, `openNew`) is built on the panel; small choosers (calendar slot, İşaretlenmemiş, epic form, convert to recurring) stay dialogs.
- Content uses `PanelHeader/PanelTitle/PanelDescription/PanelFooter` (Radix dialog titles need a dialog root).
- Calendar: while the panel is open on wide screens, the "Sprint görevleri" list hides to leave room for the grid.

## State on the client

- One small store (`web/src/lib/store.tsx`, React context + reducer) holds users, categories, the open sprints, their tasks and the backlog, rules, presence and activity.
- The store loads with `GET /api/bootstrap`. SSE events patch the store. `sprint.changed` / `planning.changed` and a reconnect load the bootstrap again. Per-type event counters (`versions`) let pages refetch their own data (retro, availability, metrics).
- Task edits are optimistic (`patchTask`); a failed call restores the old task.

## Security

- Session cookie: `HttpOnly`, `Secure` when `PUBLIC_URL` is https, `SameSite=Lax`, random 32-byte id stored in `sessions`.
- Write requests (and `POST /auth/*`) in production check the `Origin` header against `PUBLIC_URL`. Without `PUBLIC_URL`, the Origin host must equal the `Host` header.
- Passwords: scrypt (N=16384, r=8, p=1, 16-byte salt), constant-time compare, 8–200 characters. Login failures are limited to 5 per 15 minutes per email + client IP (in memory).
- Invite tokens: 32 random bytes; only the SHA-256 hash is stored; 7 days; single use.
- OAuth `state` is checked with a short-lived cookie.
- `DEV_LOGIN=1` is refused when `NODE_ENV=production`.
