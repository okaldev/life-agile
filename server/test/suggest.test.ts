import assert from "node:assert/strict";
import { test } from "node:test";
import { fold, keywordCategory, neighbours, snapSp, stems, suggestLocal, type HistoryItem } from "../src/domain/suggest.ts";

const cats = [
  { id: 1, name: "Ev" },
  { id: 2, name: "İş" },
  { id: 3, name: "Sağlık" },
  { id: 4, name: "Finans" },
];

const h = (title: string, categoryId: number | null, sp: number | null, description = ""): HistoryItem => ({ title, description, categoryId, sp });

test("suggest: folding, stems and SP snapping", () => {
  assert.equal(fold("ÇAMAŞIR Işığı"), "camasir isigi");
  assert.deepEqual(stems("Kediyi veterinere götür ve aşı yaptır"), ["kediy", "veter", "gotur", "asi", "yaptir".slice(0, 5)]);
  assert.equal(snapSp(1.4), 1);
  assert.equal(snapSp(2.6), 3);
  assert.equal(snapSp(0.3), 0.5);
});

test("suggest: similar past tasks vote for the category and give the SP median", () => {
  const history = [
    h("Market alışverişi", 1, 1),
    h("Haftalık market", 1, 2),
    h("Marketten süt al", 1, 1),
    h("Sunum hazırla", 2, 3),
    h("Elektrik faturası", 4, 0.5),
  ];
  const near = neighbours("Market listesi çıkar", history);
  assert.equal(near.length, 3);
  const s = suggestLocal("Market listesi çıkar", "", history, cats);
  assert.deepEqual([s.categoryId, s.sp, s.source], [1, 1, "local"]);
  assert.equal(s.basedOn.length, 3);
});

test("suggest: keyword fallback only to an existing category", () => {
  assert.equal(keywordCategory("Doktor randevusu al"), "Sağlık");
  assert.equal(keywordCategory("Dışarı çık"), null); // "dis" must match the whole word
  const s = suggestLocal("Kediye mama al", "", [], cats); // "Evcil hayvan" does not exist: no suggestion
  assert.equal(s.source, "none");
  const t = suggestLocal("Diş hekimine git", "", [], cats);
  assert.equal(t.categoryId, 3);
});

test("suggest: empty or unknown text gives nothing; archived categories are skipped", () => {
  assert.equal(suggestLocal("", "", [], cats).source, "none");
  assert.equal(suggestLocal("xyzqw", "", [h("Market", 1, 1)], cats).source, "none");
  const s = suggestLocal("Market", "", [h("Market", 1, null)], [{ id: 1, name: "Ev", archived: true }]);
  assert.equal(s.categoryId, null);
});

test("suggest: Gemini request uses enums of existing categories and SP; answer mapping", async () => {
  const { fromAnswer, suggestRequest } = await import("../src/domain/suggestGemini.ts");
  const ex = [{ title: "Market alışverişi", categoryId: 1, sp: 1 }];
  const req = suggestRequest("Haftalık market", "", [...cats, { id: 9, name: "Eski", archived: true }], ex);
  const props = req.generationConfig.responseSchema.properties;
  assert.deepEqual(props.category.enum, ["Ev", "İş", "Sağlık", "Finans", "YOK"]);
  assert.deepEqual(props.sp.enum, ["0", "0.5", "1", "2", "3", "4", "5"]);
  assert.match(req.contents[0].parts[0].text, /"Market alışverişi" → Ev, 1 SP/);
  assert.deepEqual(fromAnswer({ category: "sağlık", sp: "0.5" }, cats, ex), { categoryId: 3, newCategory: null, sp: 0.5, source: "gemini", basedOn: ["Market alışverişi"] });
  assert.deepEqual(fromAnswer({ category: "YOK", sp: "7" }, cats, []), { categoryId: null, newCategory: null, sp: null, source: "gemini", basedOn: [] });
  const both = fromAnswer({ category: "Ev", newCategory: "evcil hayvan", sp: "1" }, cats, []);
  assert.deepEqual([both.categoryId, both.newCategory], [1, "Evcil hayvan"]); // a pick and a more specific new option
  assert.equal(fromAnswer({ category: "YOK", newCategory: "SAĞLIK", sp: "1" }, cats, []).categoryId, 3); // "new" name that exists
});

test("suggest: OpenRouter request, JSON extraction, and embed model selection", async () => {
  const { extractJson, fromAnswer, openrouterSuggestRequest } = await import("../src/domain/suggestGemini.ts");
  const { activeEmbedModel } = await import("../src/domain/embeddings.ts");
  const ex = [{ title: "Market alışverişi", categoryId: 1, sp: 1 }];
  const req = openrouterSuggestRequest("openrouter/free", "Kredi kartı öde", "", cats, ex);
  assert.equal(req.model, "openrouter/free");
  assert.equal(req.response_format.type, "json_object");
  assert.deepEqual(req.reasoning, { enabled: false });
  assert.match(req.messages[0].content, /Ev, İş, Sağlık, Finans, YOK/);
  assert.match(req.messages[1].content, /"Market alışverişi" → Ev, 1 SP/);

  assert.deepEqual(extractJson('{"category":"Finans","sp":"0.5"}'), { category: "Finans", sp: "0.5" });
  assert.deepEqual(extractJson('```json\n{"category":"Ev","sp":"1"}\n```'), { category: "Ev", sp: "1" });
  assert.deepEqual(extractJson('Here is the result: {"category":"İş","sp":"2"} thanks'), { category: "İş", sp: "2" });
  assert.equal(extractJson("not json"), null);

  assert.deepEqual(fromAnswer({ category: "Finans", sp: 0.5 }, cats, ex, "openrouter"), {
    categoryId: 4,
    newCategory: null,
    sp: 0.5,
    source: "openrouter",
    basedOn: ["Market alışverişi"],
  });

  assert.equal(activeEmbedModel({ openrouterApiKey: "k", geminiApiKey: "g" }), "nvidia/nemotron-3.5-embed-1b:free");
  assert.equal(activeEmbedModel({ geminiApiKey: "g", embedModel: "gemini-embedding-2" }), "gemini-embedding-2");
  assert.equal(activeEmbedModel({}), null);
});

test("embeddings: normalize, dot product and blob round trip", async () => {
  const { dot, fromBlob, normalize, taskText, toBlob } = await import("../src/domain/embeddings.ts");
  const a = normalize([3, 4]);
  assert.ok(Math.abs(dot(a, a) - 1) < 1e-6);
  assert.deepEqual([...fromBlob(toBlob(a))], [...a]);
  assert.equal(taskText(" Başlık ", ""), "Başlık");
});

test("quota guard: minute and day limits, 429 cooldown, Pacific day", async () => {
  const q = await import("../src/domain/quota.ts");
  q.setQuotaDb(null);
  q.resetQuota();
  const t0 = Date.parse("2026-12-01T12:00:00Z");
  assert.equal(q.take("embed", 90, t0), true);
  assert.equal(q.take("embed", 1, t0 + 1000), false); // minute full
  assert.equal(q.available("embed", t0 + 61_000), 90); // next minute
  for (let i = 0; i < 12; i++) assert.equal(q.take("text", 1, t0 + i), true);
  assert.equal(q.take("text", 1, t0 + 20), false);
  q.rateLimited("text", t0 + 70_000);
  assert.equal(q.available("text", t0 + 80_000), 0); // cooling down after a 429
  assert.ok(q.available("text", t0 + 140_000) > 0);
  assert.equal(q.quotaDay(new Date("2026-12-02T07:30:00Z")), "2026-12-01"); // still Dec 1 in California
  q.resetQuota();
});
