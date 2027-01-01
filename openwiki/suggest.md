# Category and SP suggestion

The new-task form fills the category and story points from the title and description; the task view offers them for a task without a category or SP. Settings can suggest new categories. For timed events, the event form offers a duration-based SP suggestion chip (`shared/sp.ts`: 1–15 min → 0.5, 16–45 min → 1, 46–90 min → 2, 91–150 min → 3, 151–210 min → 4, > 210 min → 5); timed habit logs auto-assign SP with the same scale. Code: `web/src/components/app/Suggest.tsx` (shared fetch, chips, category creation), `shared/sp.ts`, `server/src/domain/embeddings.ts`, `server/src/domain/suggestGemini.ts`, `server/src/domain/suggest.ts` (local fallback), `server/src/routes/suggest.ts`, `useSuggestion` in `web/src/components/app/TaskDialog.tsx`, `CategoryIdeas` in `web/src/components/app/settings/SettingsPage.tsx`.

## Form flow

1. 600 ms after the last change of the title or description the form calls `POST /api/suggest`. Only the newest answer is used.
2. The answer fills `categoryId` and `sp` only when the field is empty or still holds an earlier suggestion. A value the user picked in this form is never replaced.
3. A line "✨ Öneri: Ev · 1 SP · benzer: “Market alışverişi”" shows what was filled and the past tasks behind it.
4. A suggested new category shows as a chip "+ Seyahat (yeni)" next to it. A click creates the category (`POST /api/categories`) and selects it. Nothing is created by itself.

## Task view

- A task without a category or without SP (not cancelled) asks for a suggestion when it opens (`taskId` is sent, so the task is not its own example).
- Chips only, for the empty fields: the existing category, the new category "(yeni)", the SP. A click applies the value (a normal task change with history). A saved task never changes by itself.

## With OPENROUTER_API_KEY or GEMINI_API_KEY

When `OPENROUTER_API_KEY` is set, the app uses OpenRouter free models (`OPENROUTER_MODEL`, default `openrouter/free`, and `OPENROUTER_EMBED_MODEL`, default `nvidia/nemotron-3.5-embed-1b:free`). Otherwise, when `GEMINI_API_KEY` is set, it uses Gemini (`GEMINI_MODEL` and `GEMINI_EMBED_MODEL`).

1. **Vectors.** Each task's text (title, then the start of the description) has a 256-number vector from the active embedding model, stored normalized in `task_embeddings` with a hash of the text and the model id. A background job embeds missing or changed tasks shortly after start and every 2 minutes; each suggestion also starts a catch-up run.
2. **Similar tasks.** The text of the new task is embedded (one call) and compared by dot product with stored vectors of visible tasks (plus legacy `group_id IS NULL`) that have a mapped category or SP (not cancelled). The 5 best, one per title, are the examples.
3. **Choice.** The active chat model gets the new task and the 5 examples ("title → category, SP"). The response is constrained to JSON with an existing (not archived) category name or `YOK`, an allowed SP (0, 0.5, 1, 2, 3, 4, 5), and an optional `newCategory`. Any value outside the allowed lists is dropped.
   It may also give `newCategory`: a more specific new category name when the chosen category is only a broad or loose fit (for example "Uçak bileti al" → Finans, and "Seyahat" as a new option). A "new" name that already exists is treated as that category.
4. **Consistency.** There is no separate learning. A corrected task is saved with the corrected values, so it becomes an example for the next similar task.

Any error or timeout (10 s for OpenRouter, 5 s for Gemini) → the local answer below.

## Without a key (local fallback)

Similar past tasks by shared word stems (Turkish folding, first 5 letters, IDF weights): weighted category vote (≥ 60 %) and weighted SP median. When history does not decide, a small keyword list maps words to an existing category. Nothing leaves the server.

## Category ideas (Settings → Kategoriler → "Kategori öner")

- `POST /api/categories/suggest` sends only the active workspace's existing categories and up to 200 recent visible task titles (plus legacy `group_id IS NULL`) with their mapped categories to the active AI provider and asks for 0–5 new categories that would each group at least 3 tasks.
- Ideas that already exist in the active workspace or match fewer than 2 real tasks are dropped. Each idea shows a reason and its tasks with "Ekle", "Ekle ve N görevi taşı" and "Yok say". Nothing is added by itself.
- Needs `OPENROUTER_API_KEY` or `GEMINI_API_KEY` (409 without either).

## Workspace isolation

- All suggestion endpoints (`POST /api/suggest`, `POST /api/categories/suggest`, MCP `suggest_task_metadata`) use the visibility of the active view (`server/src/domain/suggestScope.ts`). They scope task history, vector similarity (`nearestTasks`), epic matching (`suggestEpicId`), external AI prompts, and the in-memory cache to the same records the view shows, plus legacy `group_id IS NULL` rows.
- In the Personal hub this includes native rows plus the requesting user's assigned tasks, member habits, and assigned recurring rules from the other workspaces they belong to. Ordinary presets come from those workspaces too.
- In a sync target this includes native rows plus the records named by incoming sync rules for the rule's own user (`task_assignees`, `habit_members`, `recurring_rule_assignees`) and the synced ordinary presets. Only source workspaces where the requesting user is a member are included.
- Category lists and returned `categoryId` or `epicId` values stay valid for the active workspace. A visible synced task with a foreign category keeps its history row; `mappedCategorySql` maps its category by name to an active-workspace category when one exists, and drops only the foreign id otherwise. Epic matching scores tasks linked to active-workspace epics; visible synced tasks contribute to an active-workspace epic with the same title.
- Stale cross-workspace `category_id` or `epic_id` references on tasks are ignored in SQL so foreign categories or tasks are never suggested or sent to external AI providers.
- Passing an inaccessible `taskId` to `POST /api/suggest` (or `suggest_task_metadata`) returns `404 not found` (`canAccessRecord`). A non-member `groupId` returns `403 forbidden group`.
- `GET /api/masters` returns only predefined seed templates (with fixed names and base counts) plus custom items visible in the active view (and legacy `group_id IS NULL`), using each workspace's own spelling and local count. Category masters include the active workspace's categories and the categories of visible synced tasks.

## Using few Gemini calls

Google counts every embedded text as one request, also inside one batch request (a batch of 100 texts = 100 requests). A single `embedContent` with several texts returns one shared vector, and the async Batch API is not on the free tier, so the app sends fewer texts instead:

1. **Stored vector:** the task view uses the task's vector from `task_embeddings` when its text has not changed (no embedding call).
2. **Cache:** answers are kept in memory for 24 h (max 500), keyed by the user id, the effective visibility set, the task id, the word stems (any order), and a data version (visible tasks with a category or SP, and categories in the active workspace). A correction or a new category changes the version, so it is seen at once. Fallback answers are not cached.
3. **Typing:** the form waits 1 s after the last change (2 s while there is only one word). The task view asks once when it opens.
4. **Same task:** when the most similar past task has cosine ≥ 0.95, its category and SP are used directly (`source: "history"`), with no Flash Lite call.
5. **Background vectors:** batches of at most 90 texts and only as many as the quota allows; the rest waits for the next run (every 2 minutes).
6. **Quota guard** (`server/src/domain/quota.ts`): our own limits under the free tier: Flash Lite 12/min and 450/day, embeddings 90/min and 900/day. Day counts are stored per Pacific day (Google resets then) in `api_usage`, so a restart does not reset them. After an HTTP 429 that kind pauses for 65 s. Over a limit, suggestions use the local method.

Settings → Kategoriler shows today's use: "Gemini bugün: öneri 21/450 · benzerlik 173/900" (`GET /api/suggest/usage`).

Expected use for a couple (15–20 new tasks a day): well under 100 Flash Lite and 100 embedding calls a day.

## Privacy and cost

- On the free tier Google may use the sent text to improve its products. A billing account (for example with the monthly Google AI Pro developer credit) moves the project to the paid tier, where it does not.
- With a key, every task's title and description go to Google for the vectors, and the new task plus 5 similar titles go with each suggestion. Without a key nothing leaves the server.
- Per suggestion: one embedding call and one flash-lite call (about 300 tokens). Logs show only HTTP status or error name, never the key or task text.
