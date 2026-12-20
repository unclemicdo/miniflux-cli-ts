/** Unit tests for multilingual enhanced search helpers and BM25+ reranking. */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";

import {
  containsCjk,
  extractSnippets,
  htmlToPlainText,
  normalizeSearchQueryForServer,
  normalizeText,
  reciprocalRankFusion,
  searchEntries,
  tokenizeMultilingual,
} from "../src/search.js";

function entry(
  id: number,
  title: string,
  content: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title,
    content,
    published_at: "2026-12-01T00:00:00Z",
    status: "unread",
    starred: false,
    reading_time: 1,
    tags: [],
    feed: { id: 1, title: "Feed" },
    ...extra,
  };
}

test("htmlToPlainText removes scripts/styles and decodes entities", () => {
  const html =
    "<style>.x{color:red}</style><script>alert(1)</script>" +
    "<h1>Hello&nbsp;<b>World</b></h1><p>A &amp; B &#39;x&#39; &#x4E2D;</p>";
  const text = htmlToPlainText(html);
  assert.equal(text, "Hello World A & B 'x' 中");
  assert.ok(!text.includes("<"));
  assert.ok(!text.includes("alert"));
  assert.ok(!text.includes("color:red"));
});

test("htmlToPlainText decodes expanded named entities and skips surrogate entities", () => {
  const html =
    "<p>&iuml; &aacute; &Omega; &omega; &rarr; &le; &euro; &nbsp; " +
    "&#8212; &#x2014; &#xD800; &#55296;</p>";
  const text = htmlToPlainText(html);
  assert.ok(text.includes("ï"));
  assert.ok(text.includes("á"));
  assert.ok(text.includes("Ω"));
  assert.ok(text.includes("ω"));
  assert.ok(text.includes("→"));
  assert.ok(text.includes("≤"));
  assert.ok(text.includes("€"));
  assert.ok(text.includes("— —"));
  assert.ok(text.includes("&#xD800;"));
  assert.ok(text.includes("&#55296;"));
  assert.ok(!/[\uD800-\uDFFF]/.test(text));
});

test("normalizeText folds diacritics, width and German sharp s", () => {
  assert.equal(normalizeText("ＣＡＦÉ Résumé über Straße España análise"), "cafe resume uber strasse espana analise");
  assert.equal(normalizeText("crème brûlée"), "creme brulee");
});

test("tokenizeMultilingual splits mixed CJK/Latin and CJK words", () => {
  assert.deepEqual(tokenizeMultilingual("RAG检索优化"), ["rag", "检索", "优", "化"]);
  assert.deepEqual(tokenizeMultilingual("MCP协议实战"), ["mcp", "协议", "实战"]);
  assert.deepEqual(tokenizeMultilingual("Claude3.5工具调用"), ["claude3", "5", "工具", "调", "用"]);
  assert.ok(tokenizeMultilingual("面向大语言模型的检索增强生成系统优化实践").includes("检索"));
  assert.ok(tokenizeMultilingual("繁體中文檢索架構").includes("檢索"));
  assert.ok(tokenizeMultilingual("分散システムと全文検索").includes("全文"));
  assert.ok(tokenizeMultilingual("자연어 처리와 검색 엔진").includes("자연어"));
  // Longer CJK words also emit 2-gram fallback tokens.
  const longCjk = tokenizeMultilingual("共和国");
  assert.ok(longCjk.includes("共和国"));
  assert.ok(longCjk.includes("共和"));
  assert.ok(longCjk.includes("和国"));
});

test("containsCjk detects Han, kana and Hangul but not Latin", () => {
  assert.equal(containsCjk("检索增强"), true);
  assert.equal(containsCjk("システム"), true);
  assert.equal(containsCjk("자연어"), true);
  assert.equal(containsCjk("postgresql indexing"), false);
});

test("searchEntries ranks title field hits above incidental content mentions", () => {
  const entries = [
    entry(1, "Quantum Mechanics Overview", "<p>Long unrelated body about physics.</p>"),
    entry(2, "Weekly Notebook", "<p>We briefly mention quantum near the end.</p>"),
  ];
  const result = searchEntries({ queries: ["quantum"], entries });
  assert.equal(result.hits.length, 2);
  assert.equal(result.hits[0]!.entry.id, 1);
  assert.ok(result.hits[0]!.matchedFields.includes("title"));
  assert.equal(result.hits[1]!.entry.id, 2);
  assert.deepEqual(result.hits[1]!.matchedFields, ["content"]);
});

test("searchEntries matches CJK subwords and 2-gram fallback without spaces", () => {
  const entries = [
    entry(1, "面向大语言模型的检索增强生成系统优化实践", "<p>关于检索增强生成与知识库的文章。</p>"),
    entry(2, "繁體中文檢索架構", "<p>討論全文檢索與架構設計。</p>"),
    entry(3, "中华人民共和国简史", "<p>历史文章，不含目标词。</p>"),
  ];
  const subword = searchEntries({ queries: ["检索增强"], entries });
  assert.equal(subword.hits[0]!.entry.id, 1);
  assert.ok(subword.hits[0]!.matchedFields.includes("title"));
  assert.ok(subword.hits[0]!.snippets.length > 0);

  const traditional = searchEntries({ queries: ["檢索"], entries });
  assert.ok(traditional.hits.some((hit) => hit.entry.id === 2));

  const bigram = searchEntries({ queries: ["共和"], entries });
  assert.equal(bigram.hits[0]!.entry.id, 3);
});

test("searchEntries supports Japanese and Korean queries", () => {
  const entries = [
    entry(1, "分散システムと全文検索", "<p>検索エンジンの設計について。</p>"),
    entry(2, "자연어 처리와 검색 엔진", "<p>자연어 검색 시스템 소개.</p>"),
  ];
  const ja = searchEntries({ queries: ["全文検索"], entries });
  assert.equal(ja.hits[0]!.entry.id, 1);
  assert.ok(ja.hits[0]!.snippets.length > 0);

  const ko = searchEntries({ queries: ["자연어"], entries });
  assert.equal(ko.hits[0]!.entry.id, 2);
});

test("searchEntries folds Western diacritics, prefixes and mild Latin typos", () => {
  const entries = [
    entry(1, "Café résumé", "<p>Un café à Paris, résumé disponible.</p>"),
    entry(2, "Über die Straße", "<p>Ein Weg über die Straße.</p>"),
    entry(3, "Análisis de España", "<p>Estudio sobre España.</p>"),
    entry(4, "PostgreSQL Indexing", "<p>Database indexing techniques.</p>"),
  ];
  assert.equal(searchEntries({ queries: ["cafe"], entries }).hits[0]!.entry.id, 1);
  assert.equal(searchEntries({ queries: ["strasse"], entries }).hits[0]!.entry.id, 2);
  assert.equal(searchEntries({ queries: ["espana"], entries }).hits[0]!.entry.id, 3);
  assert.equal(searchEntries({ queries: ["analis"], entries }).hits[0]!.entry.id, 3);
  assert.equal(searchEntries({ queries: ["postgrsql"], entries }).hits[0]!.entry.id, 4);
});

test("tokenizeMultilingual preserves technical composite tokens on both sides", () => {
  assert.deepEqual(
    tokenizeMultilingual("C++ Python C# F# .NET Node.js gpt-4o HTTP/2 tls-1.3 utf-8 sha-256 *.js"),
    ["c++", "python", "c#", "f#", ".net", "node.js", "gpt-4o", "http/2", "tls-1.3", "utf-8", "sha-256", "*.js"],
  );
  assert.deepEqual(tokenizeMultilingual("C++"), ["c++"]);
  assert.deepEqual(tokenizeMultilingual("C#"), ["c#"]);
  assert.deepEqual(tokenizeMultilingual(".NET"), [".net"]);
  assert.deepEqual(tokenizeMultilingual("gpt-4o-mini"), ["gpt-4o-mini"]);
  assert.deepEqual(tokenizeMultilingual("tls-1.3 and 1.2.3"), ["tls-1.3", "and", "1", "2", "3"]);
  assert.deepEqual(tokenizeMultilingual("C++ -term"), ["c++", "term"]);
  assert.deepEqual(tokenizeMultilingual("-5"), ["5"]);
  assert.ok(!tokenizeMultilingual("C++").includes("c"));
  assert.ok(!tokenizeMultilingual("C#").includes("c"));
  assert.ok(!tokenizeMultilingual("F#").includes("f"));
  assert.deepEqual(tokenizeMultilingual("Claude3.5"), ["claude3", "5"]);
  for (const url of [
    "https://example.com/http/2?x=gpt-4o",
    "https://example.com/path/http/2?x=gpt-4o",
    "https://example.com/node.js",
    "https://example.com/*.js",
    "https://example.com/c++",
  ]) {
    const tokens = tokenizeMultilingual(url);
    assert.ok(!tokens.includes("http/2"), url);
    assert.ok(!tokens.includes("gpt-4o"), url);
    assert.ok(!tokens.includes("node.js"), url);
    assert.ok(!tokens.includes("*.js"), url);
    assert.ok(!tokens.includes("c++"), url);
  }
  assert.deepEqual(tokenizeMultilingual("node.js *.js http/2 gpt-4o"), [
    "node.js",
    "*.js",
    "http/2",
    "gpt-4o",
  ]);
});

test("normalizeSearchQueryForServer strips paired and unmatched quotes", () => {
  assert.equal(normalizeSearchQueryForServer('"MCP 协议"'), "MCP 协议");
  assert.equal(normalizeSearchQueryForServer("“MCP 协议”"), "MCP 协议");
  assert.equal(normalizeSearchQueryForServer("「MCP 协议」"), "MCP 协议");
  assert.equal(normalizeSearchQueryForServer('foo "bar'), "foo bar");
  assert.equal(normalizeSearchQueryForServer('"MCP 协议'), "MCP 协议");
  assert.equal(normalizeSearchQueryForServer("foo “bar"), "foo bar");
  assert.equal(normalizeSearchQueryForServer("foo 「bar"), "foo bar");
  assert.equal(normalizeSearchQueryForServer("foo bar”"), "foo bar");
});

test("searchEntries matches technical tokens exactly and keeps prefix behavior", () => {
  const entries = [
    entry(1, "C++ Guide", "<p>Modern C++ patterns.</p>"),
    entry(2, "C# Guide", "<p>Modern C# patterns.</p>"),
    entry(3, "Plain C", "<p>The letter c appears here.</p>"),
    entry(4, ".NET Runtime", "<p>Running on .net runtime.</p>"),
    entry(5, "Node.js Server", "<p>Build with node.js today.</p>"),
    entry(6, "gpt-4o notes", "<p>About gpt-4o usage.</p>"),
    entry(7, "HTTP/2 Overview", "<p>Protocol http/2 details.</p>"),
  ];
  const cpp = searchEntries({ queries: ["C++"], entries });
  assert.deepEqual(cpp.hits.map((hit) => hit.entry.id), [1]);
  assert.deepEqual(cpp.hits[0]!.matchedTerms, ["c++"]);
  assert.deepEqual(
    searchEntries({ queries: ["C#"], entries }).hits.map((hit) => hit.entry.id),
    [2],
  );
  assert.deepEqual(
    searchEntries({ queries: [".NET"], entries }).hits.map((hit) => hit.entry.id),
    [4],
  );
  assert.deepEqual(
    searchEntries({ queries: ["Node.js"], entries }).hits.map((hit) => hit.entry.id),
    [5],
  );
  assert.deepEqual(
    searchEntries({ queries: ["node"], entries }).hits.map((hit) => hit.entry.id),
    [5],
  );
  assert.deepEqual(
    searchEntries({ queries: ["gpt"], entries }).hits.map((hit) => hit.entry.id),
    [6],
  );
  assert.deepEqual(
    searchEntries({ queries: ["gpt-4o"], entries }).hits.map((hit) => hit.entry.id),
    [6],
  );
  assert.deepEqual(
    searchEntries({ queries: ["HTTP/2"], entries }).hits.map((hit) => hit.entry.id),
    [7],
  );
});

test("searchEntries hard-filters quoted phrases and strips quotes from terms", () => {
  const entries = [
    entry(1, "MCP 协议实战", "<p>本文讲解MCP 协议与工具调用。</p>"),
    entry(2, "MCP and 协议", "<p>MCP appears here and 协议 appears elsewhere.</p>"),
  ];
  for (const query of ['"MCP 协议"', "“MCP 协议”", "「MCP 协议」"]) {
    const result = searchEntries({ queries: [query], entries });
    assert.deepEqual(result.hits.map((hit) => hit.entry.id), [1], query);
    assert.deepEqual(result.hits[0]!.matchedTerms.sort(), ["mcp", "协议"].sort());
    assert.ok(result.hits[0]!.snippets[0]?.includes("MCP 协议"));
    for (const term of result.hits[0]!.matchedTerms) {
      assert.ok(!term.includes('"') && !term.includes("“") && !term.includes("「"));
    }
  }
  const unquoted = searchEntries({ queries: ["MCP 协议"], entries });
  assert.equal(unquoted.hits.length, 2);
});

test("searchEntries exclude filters by token boundary and keeps substring words", () => {
  const entries = [
    entry(1, "AI news", "<p>ai news today</p>"),
    entry(2, "Email and train news", "<p>email train news</p>"),
    entry(3, "C++ guide", "<p>c++ guide</p>"),
    entry(4, "C# guide", "<p>c# guide</p>"),
  ];
  const ai = searchEntries({
    queries: ["news"],
    entries,
    excludeTerms: ["ai"],
  });
  assert.deepEqual(ai.hits.map((hit) => hit.entry.id).sort(), [2]);
  assert.ok(!ai.hits[0]!.matchedTerms.includes("ai"));
  const cpp = searchEntries({
    queries: ["guide"],
    entries,
    excludeTerms: ["C++"],
  });
  assert.deepEqual(cpp.hits.map((hit) => hit.entry.id), [4]);

  const phraseEntries = [
    entry(5, "machine stuff", "<p>learning algorithms</p>"),
    entry(6, "machine learning guide", "<p>machine learning intro</p>"),
    entry(7, "检索增强生成", "<p>检索增强生成系统</p>"),
    entry(8, "检索与增强", "<p>检索 与 增强 分开</p>"),
  ];
  const machine = searchEntries({
    queries: ["machine"],
    entries: phraseEntries,
    excludeTerms: ["machine learning"],
  });
  assert.deepEqual(machine.hits.map((hit) => hit.entry.id), [5]);
  const cjkPhrase = searchEntries({
    queries: ["检索"],
    entries: phraseEntries,
    excludeTerms: ["检索增强"],
  });
  assert.deepEqual(cjkPhrase.hits.map((hit) => hit.entry.id), [8]);
});

test("searchEntries indexes normalized url host and path without scheme or query noise", () => {
  const entries = [
    entry(1, "Repo notes", "<p>plain content one</p>", {
      url: "https://www.GitHub.com/Org/Project/?utm_source=newsletter#readme",
    }),
    entry(2, "Paper notes", "<p>plain content two</p>", {
      url: "https://arxiv.org/pdf/2401.12345.pdf",
    }),
    entry(3, "Other notes", "<p>plain content three</p>", {
      url: "https://example.com/blog/post",
    }),
  ];
  const github = searchEntries({ queries: ["github.com"], entries });
  assert.equal(github.hits[0]!.entry.id, 1);
  const arxiv = searchEntries({ queries: ["arxiv.org"], entries });
  assert.equal(arxiv.hits[0]!.entry.id, 2);
  const pathHit = searchEntries({ queries: ["project"], entries });
  assert.deepEqual(pathHit.hits.map((hit) => hit.entry.id), [1]);
  assert.ok(pathHit.hits[0]!.matchedFields.includes("url"));
  for (const noise of ["https", "www", "utm_source", "readme"]) {
    const result = searchEntries({ queries: [noise], entries });
    assert.equal(result.hits.length, 0, `${noise} must not match from discarded url parts`);
  }
});

test("searchEntries falls back to original_content only when content is empty", () => {
  const entries = [
    entry(1, "Empty body", "", {
      original_content: "<p>fallbacktoken appears in original only.</p>",
    }),
    entry(2, "Has body", "<p>contenttoken in body.</p>", {
      original_content: "<p>originalonlytoken should stay unindexed.</p>",
    }),
  ];
  const fallback = searchEntries({ queries: ["fallbacktoken"], entries });
  assert.deepEqual(fallback.hits.map((hit) => hit.entry.id), [1]);
  assert.ok(fallback.hits[0]!.snippets[0]?.includes("fallbacktoken"));
  assert.equal(searchEntries({ queries: ["originalonlytoken"], entries }).hits.length, 0);
  const body = searchEntries({ queries: ["contenttoken"], entries });
  assert.deepEqual(body.hits.map((hit) => hit.entry.id), [2]);
});

test("searchEntries indexes head and tail of very long content without duplicate hits", () => {
  const content70k = `<p>${"filler ".repeat(11_000)}seventytailmarker</p>`;
  const content200k = `<p>${"filler ".repeat(32_000)}twohundredtailmarker</p>`;
  const entries = [
    entry(1, "Long seventy", content70k),
    entry(2, "Long two hundred", content200k),
  ];
  assert.ok(content70k.length > 70_000 && content200k.length > 200_000);
  const tail70 = searchEntries({ queries: ["seventytailmarker"], entries });
  assert.deepEqual(tail70.hits.map((hit) => hit.entry.id), [1]);
  assert.ok((tail70.hits[0]!.snippets[0] ?? "").includes("seventytail"));
  const tail200 = searchEntries({ queries: ["twohundredtailmarker"], entries });
  assert.deepEqual(tail200.hits.map((hit) => hit.entry.id), [2]);
  assert.ok((tail200.hits[0]!.snippets[0] ?? "").includes("twohundredtail"));
});

test("searchEntries handles mixed Chinese/English code-switching queries", () => {
  const entries = [
    entry(1, "RAG检索优化", "<p>MCP协议实战与Claude3.5工具调用。</p>"),
    entry(2, "Other", "<p>No matching terms here.</p>"),
  ];
  assert.equal(searchEntries({ queries: ["MCP协议"], entries }).hits[0]!.entry.id, 1);
  assert.equal(searchEntries({ queries: ["RAG 检索"], entries }).hits[0]!.entry.id, 1);
  assert.equal(searchEntries({ queries: ["MCP"], entries }).hits[0]!.entry.id, 1);
  assert.equal(searchEntries({ queries: ["Claude3.5工具调用"], entries }).hits[0]!.entry.id, 1);
});

test("searchEntries suppresses CJK single-char noise and keeps matched terms clean", () => {
  const entries = [
    entry(
      1,
      "大厂裁员潮与大众消费趋势分析",
      "<p>大量公司大幅裁员，大部分人关注大众消费与大众话题。</p>",
    ),
    entry(2, "大模型应用指南", "<p>本文介绍大模型在检索增强中的应用。</p>"),
    entry(3, "超大模型部署", "<p>如何部署超大模型到生产环境。</p>"),
  ];
  const queryTokens = new Set(tokenizeMultilingual("大模型"));
  const result = searchEntries({ queries: ["大模型"], entries });
  const ids = result.hits.map((hit) => hit.entry.id);
  assert.ok(!ids.includes(1), "single-char prefix noise must not recall unrelated 大 articles");
  assert.ok(ids.includes(2) && ids.includes(3));
  for (const hit of result.hits) {
    for (const term of hit.matchedTerms) {
      assert.ok(queryTokens.has(term), `unexpected matched term: ${term}`);
    }
    assert.equal(
      hit.matchedTerms.some((term) => ["大家", "大量", "大幅", "大部分", "大众", "大厂"].includes(term)),
      false,
    );
  }
  const boundary = result.hits.find((hit) => hit.entry.id === 3)!;
  assert.ok(boundary.matchedTerms.includes("模型"));
  assert.ok(boundary.strongMatch);
  assert.ok(boundary.snippets[0]?.includes("大模型"));
});

test("searchEntries ranks coverage and original phrases above title-only partial hits", () => {
  const build = (targetId: number, queryTerms: string, noiseContent: string) =>
    [
      entry(targetId + 1, "增强方法总结", `<p>${noiseContent}</p>`),
      entry(targetId + 2, "检索技巧", `<p>一些检索技巧。</p>`),
      entry(targetId, "深入理解生成技术", `<p>正文详细讨论${queryTerms}的方法。</p>`),
    ];

  const cjk = searchEntries({ queries: ["检索增强"], entries: build(10, "检索增强", "一些增强方法。") });
  assert.equal(cjk.hits[0]!.entry.id, 10);
  const strongCjk = cjk.hits[0]!;
  const partialCjk = cjk.hits.find((hit) => hit.entry.id === 11)!;
  assert.ok(strongCjk.score > 0.75 && strongCjk.score < 1.1, `unexpected strong score ${strongCjk.score}`);
  assert.ok(partialCjk.score < 0.25, `unexpected partial score ${partialCjk.score}`);
  assert.ok(strongCjk.score > partialCjk.score * 4);
  assert.deepEqual(strongCjk.matchedTerms, ["检索", "增强"]);
  assert.notEqual(strongCjk.score.toFixed(6), "1.016393");

  const mcp = searchEntries({
    queries: ["MCP 协议"],
    entries: [
      entry(20, "协议设计", "<p>网络协议设计。</p>"),
      entry(21, "实践记录", "<p>正文讲解MCP协议与工具调用。</p>"),
    ],
  });
  assert.equal(mcp.hits[0]!.entry.id, 21);
  assert.ok(mcp.hits[0]!.score > mcp.hits[1]!.score * 4);

  const rag = searchEntries({
    queries: ["RAG 检索"],
    entries: [
      entry(30, "检索优化", "<p>检索系统优化。</p>"),
      entry(31, "实践记录", "<p>RAG 检索系统实践。</p>"),
    ],
  });
  assert.equal(rag.hits[0]!.entry.id, 31);
  assert.ok(rag.hits[0]!.score > rag.hits[1]!.score * 4);
});

test("searchEntries snippets prefer phrases and fall back to fuzzy document terms", () => {
  const noise = "大家大量大幅大部分大众讨论。".repeat(20);
  const cjk = searchEntries({
    queries: ["大模型"],
    entries: [
      entry(
        1,
        "技术文章",
        `<p>${noise}${"无关铺垫内容。".repeat(20)}核心段落讲解大模型的部署实践与优化。${"大".repeat(80)}</p>`,
      ),
    ],
    maxSnippets: 1,
    snippetChars: 60,
  });
  assert.equal(cjk.hits.length, 1);
  const cjkSnippet = cjk.hits[0]!.snippets[0] ?? "";
  assert.ok(cjkSnippet.includes("大模型"));
  assert.ok(!cjkSnippet.includes("大部分"));

  const typo = searchEntries({
    queries: ["postgrsql"],
    entries: [entry(2, "PostgreSQL Indexing", "<p>Database indexing techniques with PostgreSQL.</p>")],
  });
  assert.equal(typo.hits[0]!.entry.id, 2);
  assert.ok(typo.hits[0]!.snippets[0]?.includes("PostgreSQL"));

  const prefix = searchEntries({
    queries: ["analis"],
    entries: [entry(3, "Análisis de España", "<p>Estudio sobre España y análisis de datos.</p>")],
  });
  assert.equal(prefix.hits[0]!.entry.id, 3);
  assert.ok(prefix.hits[0]!.snippets[0]?.includes("análisis"));
});

test("searchEntries fuses multiple queries with RRF and deduplicates ids", () => {
  const entries = [
    entry(1, "MCP and Model Context Protocol", "<p>Both MCP and Model Context Protocol appear.</p>"),
    entry(2, "MCP only", "<p>MCP mention only.</p>"),
    entry(3, "Model Context Protocol only", "<p>Model Context Protocol mention only.</p>"),
  ];
  const result = searchEntries({ queries: ["MCP", "Model Context Protocol"], entries });
  const ids = result.hits.map((hit) => hit.entry.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[0], 1);
  assert.ok(ids.includes(2) && ids.includes(3));
});

test("reciprocalRankFusion sums discounted ranks", () => {
  const fused = reciprocalRankFusion([[1, 2], [2, 3]]);
  assert.ok((fused.get(2) ?? 0) > (fused.get(1) ?? 0));
  assert.ok((fused.get(2) ?? 0) > (fused.get(3) ?? 0));
  assert.equal(fused.get(1), 1 / 61);

  const stringFused = reciprocalRankFusion([["a", "b"], ["b", "c"]]);
  assert.ok((stringFused.get("b") ?? 0) > (stringFused.get("a") ?? 0));
  assert.equal(stringFused.get("a"), 1 / 61);
});

test("searchEntries fuses non-numeric string ids with RRF", () => {
  const entries = [
    entry(1, "MCP and Model Context Protocol", "<p>Both MCP and Model Context Protocol appear.</p>", {
      id: "entry-both",
    }),
    entry(2, "MCP only", "<p>MCP mention only.</p>", { id: "entry-mcp" }),
    entry(3, "Model Context Protocol only", "<p>Model Context Protocol mention only.</p>", {
      id: "entry-protocol",
    }),
  ];
  const result = searchEntries({ queries: ["MCP", "Model Context Protocol"], entries });
  assert.equal(result.hits[0]!.entry.id, "entry-both");
  assert.equal(new Set(result.hits.map((hit) => hit.entry.id)).size, result.hits.length);
});

test("searchEntries recency decay favors fresh entries without zeroing old ones", () => {
  const now = Date.parse("2026-12-17T00:00:00Z");
  const entries = [
    entry(1, "Quantum old", "<p>quantum physics</p>", { published_at: "2026-08-01T00:00:00Z" }),
    entry(2, "Quantum new", "<p>quantum physics</p>", { published_at: "2026-12-15T00:00:00Z" }),
  ];
  const hot = searchEntries({ queries: ["quantum"], entries, now }).hits;
  const hotOld = hot.find((hit) => hit.entry.id === 1)!;
  const hotNew = hot.find((hit) => hit.entry.id === 2)!;
  const decayed = searchEntries({
    queries: ["quantum"],
    entries,
    now,
    recencyHalfLifeDays: 30,
  }).hits;
  assert.equal(decayed[0]!.entry.id, 2);
  const decayedOld = decayed.find((hit) => hit.entry.id === 1)!;
  const decayedNew = decayed.find((hit) => hit.entry.id === 2)!;
  assert.ok(decayedOld.score > 0);
  assert.ok(decayedOld.score / hotOld.score < decayedNew.score / hotNew.score);
  assert.ok(decayedNew.score > decayedOld.score * 1.5);
});

test("extractSnippets returns bounded, merged KWIC windows with clean text", () => {
  const text =
    "prefix padding words before alpha hit and then beta hit but there are many more trailing words to force truncation";
  const snippets = extractSnippets(text, ["alpha", "beta"], { maxSnippets: 2, snippetChars: 45 });
  assert.equal(snippets.length, 1);
  assert.ok(snippets[0]!.includes("alpha"));
  assert.ok(snippets[0]!.includes("beta"));
  assert.ok(Array.from(snippets[0]!).length <= 45);
  assert.ok(snippets[0]!.startsWith("...") || snippets[0]!.endsWith("..."));
});

test("extractSnippets folds diacritics and does not split surrogate pairs", () => {
  const text = `😀😀 ${"word ".repeat(12)}café ${"pad ".repeat(10)}😀`;
  const snippets = extractSnippets(text, ["cafe"], { maxSnippets: 1, snippetChars: 40 });
  assert.equal(snippets.length, 1);
  assert.ok(snippets[0]!.includes("café"));
  assert.ok(Array.from(snippets[0]!).length <= 40);
  for (const char of snippets[0]!) {
    const code = char.codePointAt(0)!;
    assert.ok(code >= 0 && code <= 0x10ffff);
  }
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(snippets[0]!));
});

test("searchEntries dedupe-by url normalizes tracking params and preserves distinct queries", () => {
  const entries = [
    entry(1, "One", "<p>targetterm</p>", {
      url: "HTTPS://Example.COM:443/post/?utm_source=news&b=2&a=1#one",
    }),
    entry(2, "Two", "<p>targetterm</p>", {
      url: "https://example.com/post?a=1&b=2&utm_medium=x",
    }),
    entry(3, "Three", "<p>targetterm</p>", {
      url: "https://example.com/post?a=1&b=3",
    }),
    entry(4, "Empty url", "<p>targetterm</p>", { url: "" }),
    entry(5, "Bad url", "<p>targetterm</p>", { url: "not a url" }),
    entry(6, "Id one", "<p>targetterm</p>", { url: "https://example.com/a?id=1" }),
    entry(7, "Id two", "<p>targetterm</p>", { url: "https://example.com/a?id=2" }),
  ];
  const result = searchEntries({ queries: ["targetterm"], entries, dedupeBy: "url" });
  assert.equal(result.totalHits, 7);
  assert.equal(result.duplicatesRemoved, 1);
  assert.deepEqual(
    result.hits.map((hit) => hit.entry.id).sort((a, b) => Number(a) - Number(b)),
    [1, 3, 4, 5, 6, 7],
  );
});

test("searchEntries dedupe-by title/hash respects missing keys and limit order", () => {
  const titles = [
    entry(1, "Same   Title", "<p>targetterm</p>"),
    entry(2, "same title", "<p>targetterm</p>"),
    entry(3, "Different", "<p>targetterm</p>"),
  ];
  const titleResult = searchEntries({ queries: ["targetterm"], entries: titles, dedupeBy: "title" });
  assert.equal(titleResult.totalHits, 3);
  assert.equal(titleResult.duplicatesRemoved, 1);
  assert.deepEqual(
    titleResult.hits.map((hit) => hit.entry.id).sort((a, b) => Number(a) - Number(b)),
    [1, 3],
  );

  const hashes = [
    entry(1, "Hash one", "<p>targetterm</p>", { url: "https://example.com/same", hash: "h1" }),
    entry(2, "No hash", "<p>targetterm</p>", { url: "https://example.com/same" }),
    entry(3, "Hash dup", "<p>targetterm</p>", { hash: "h1" }),
    entry(4, "Empty hash", "<p>targetterm</p>", { hash: "" }),
  ];
  const hashResult = searchEntries({ queries: ["targetterm"], entries: hashes, dedupeBy: "hash" });
  assert.equal(hashResult.totalHits, 4);
  assert.equal(hashResult.duplicatesRemoved, 1);
  assert.deepEqual(
    hashResult.hits.map((hit) => hit.entry.id).sort((a, b) => Number(a) - Number(b)),
    [1, 2, 4],
    "missing hash must not fall back to url",
  );

  const limited = searchEntries({
    queries: ["targetterm"],
    entries: [
      entry(1, "A", "<p>targetterm</p>", { url: "https://example.com/x" }),
      entry(2, "B", "<p>targetterm</p>", { url: "https://example.com/x/" }),
      entry(3, "C", "<p>targetterm</p>", { url: "https://example.com/y" }),
      entry(4, "D", "<p>targetterm</p>", { url: "https://example.com/z" }),
    ],
    dedupeBy: "url",
    limit: 2,
  });
  assert.equal(limited.totalHits, 4);
  assert.equal(limited.duplicatesRemoved, 1);
  assert.equal(limited.hits.length, 2);
  assert.equal(
    limited.hits.some((hit) => hit.entry.id === 2),
    false,
  );
});

test("searchEntries 500 mixed-language entries stay under 300ms", () => {
  const entries: Record<string, unknown>[] = [];
  for (let i = 0; i < 250; i++) {
    entries.push(
      entry(
        i + 1,
        `Retrieval augmented generation ${i}`,
        `<p>${"retrieval augmented generation search indexing ".repeat(12)} entry ${i}</p>`,
        { feed: { id: 1, title: "English Feed" } },
      ),
    );
  }
  for (let i = 250; i < 500; i++) {
    entries.push(
      entry(
        i + 1,
        `面向大语言模型的检索增强生成系统优化实践 ${i}`,
        `<p>${"检索增强生成与全文检索架构设计优化实践 ".repeat(12)} 第 ${i} 篇</p>`,
        { feed: { id: 2, title: "中文订阅源" } },
      ),
    );
  }
  const started = performance.now();
  const result = searchEntries({
    queries: ["retrieval augmented", "检索增强"],
    entries,
    maxSnippets: 2,
    snippetChars: 160,
    limit: 20,
  });
  const elapsed = performance.now() - started;
  assert.ok(result.hits.length > 0);
  assert.ok(elapsed < 300, `500-entry index+search+snippets took ${elapsed.toFixed(1)}ms`);
});

test("searchEntries meets latency budgets on 500 realistic mixed-language entries", () => {
  const zhSentence =
    "本文讨论大语言模型与检索增强生成系统在知识库和智能体提示词中的优化实践，以及向量检索、上下文协议和工具调用设计。";
  const enSentence =
    "Retrieval augmented generation, vector search, embeddings, knowledge base indexing, prompt engineering and agent workflows. ";
  const entries: Record<string, unknown>[] = [];
  let totalBytes = 0;
  for (let i = 0; i < 500; i++) {
    const zh = `<p>${zhSentence.repeat(40)}第${i}篇。</p>`;
    const en = `<p>${enSentence.repeat(25)}entry ${i}.</p>`;
    const content = i % 2 === 0 ? zh + en : en + zh;
    totalBytes += Buffer.byteLength(content);
    entries.push(
      entry(
        i + 1,
        i % 2 === 0
          ? `面向大语言模型的检索增强生成系统优化实践 ${i}`
          : `Retrieval Augmented Generation ${i}`,
        content,
        { feed: { id: 1, title: "Mixed Feed" } },
      ),
    );
  }
  assert.ok(
    totalBytes >= 4_500_000 && totalBytes <= 5_500_000,
    `expected ~5 MB of HTML content, got ${totalBytes} bytes`,
  );

  const latinStarted = performance.now();
  const latin = searchEntries({ queries: ["retrieval augmented"], entries, limit: 20 });
  const latinElapsed = performance.now() - latinStarted;
  assert.equal(latin.hits.length, 20);
  assert.ok(latinElapsed < 150, `500-entry Latin search took ${latinElapsed.toFixed(1)}ms`);

  const cjkStarted = performance.now();
  const cjk = searchEntries({ queries: ["检索增强"], entries, limit: 20 });
  const cjkElapsed = performance.now() - cjkStarted;
  assert.equal(cjk.hits.length, 20);
  assert.ok(cjkElapsed < 350, `500-entry CJK search took ${cjkElapsed.toFixed(1)}ms`);
});
