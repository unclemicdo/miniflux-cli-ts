/** Lightweight multilingual enhanced search helpers and BM25+ reranking. */

import MiniSearch, { type SearchResult } from "minisearch";

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN_ONLY_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;
const CJK_RUN_SPLIT_RE = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)/gu;
const CJK_RUN_ALL_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const ALNUM_RUN_RE = /[\p{L}\p{N}]+/gu;
const TECH_TOKEN_PRESCAN_RE = /[+#./-]/;
const TECH_TOKEN_RE =
  /(?<![a-z0-9/:?&=#._-])(?:c\+\+|c#|f#|\.net|\*\.[a-z0-9]+|http\/[123](?:\.[0-9x]+)*|[a-z][a-z0-9]*\.js|[a-z][a-z0-9]*(?:-[a-z0-9]+)*-\d[a-z0-9]*(?:\.[a-z0-9]+)*(?:-[a-z0-9]+)*)(?![a-z0-9])/g;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HANGUL_RE = /\p{Script=Hangul}/u;
const ASCII_RE = /^[\x00-\x7F]*$/;
const LATIN_PREFIX_RE = /^[a-z0-9]{2,}$/;
const LATIN_FUZZY_RE = /^[a-z0-9]{5,}$/;
const SEARCH_INDEX_CONTENT_LIMIT = 131_072;
const SEARCH_INDEX_HEAD_TAIL = 65_536;
const INDEX_TOKEN_FREQUENCY_CAP = 3;
const SCORE_SATURATION_K = 0.5;
const STRONG_SCORE_FLOOR = 0.75;
const STRONG_SCORE_SPAN = 0.2;
const HTML_TOKEN_RE =
  /<!--[\s\S]*?-->|<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>|<(br)\s*\/?>|<\/?(p|div|li|ul|ol|tr|table|section|article|blockquote|pre|h[1-6]|hr)\b[^>]*>|<[^>]*>/gi;
const HTML_STRIP_RE =
  /(?:<!--[\s\S]*?-->|<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>|<br\s*\/?>|<\/?(?:p|div|li|ul|ol|tr|table|section|article|blockquote|pre|h[1-6]|hr)\b[^>]*>|<[^>]*>|[\t\n\r\f\v ]+)+/gi;
const SHARP_S_REPLACEMENTS: Record<string, string> = {
  ß: "ss",
  æ: "ae",
  œ: "oe",
  ø: "o",
  ł: "l",
  đ: "d",
};
const COMBINING_DIACRITICS_RE = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g;
const FOLD_STABLE_RE =
  /^[\x00-\x7F\u3001-\u3035\u3037\u303B-\u303F\u3040-\u309A\u309D-\u309E\u30A0-\u30FE\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]*$/u;
const UNICODE_WHITESPACE_RE =
  /[\u0085\u00a0\u1680\u180e\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

const SEARCH_FIELDS = ["title", "tags", "feed_title", "author", "url", "content"] as const;

export const FIELD_BOOSTS: Record<string, number> = {
  title: 3.0,
  tags: 1.5,
  feed_title: 1.5,
  author: 1.2,
  url: 0.45,
  content: 1.0,
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  iexcl: "¡",
  cent: "¢",
  pound: "£",
  curren: "¤",
  yen: "¥",
  brvbar: "¦",
  sect: "§",
  uml: "¨",
  copy: "©",
  ordf: "ª",
  laquo: "«",
  not: "¬",
  shy: "\u00ad",
  reg: "®",
  macr: "¯",
  deg: "°",
  plusmn: "±",
  sup2: "²",
  sup3: "³",
  acute: "´",
  micro: "µ",
  para: "¶",
  middot: "·",
  cedil: "¸",
  sup1: "¹",
  ordm: "º",
  raquo: "»",
  frac14: "¼",
  frac12: "½",
  frac34: "¾",
  iquest: "¿",
  Agrave: "À",
  Aacute: "Á",
  Acirc: "Â",
  Atilde: "Ã",
  Auml: "Ä",
  Aring: "Å",
  AElig: "Æ",
  Ccedil: "Ç",
  Egrave: "È",
  Eacute: "É",
  Ecirc: "Ê",
  Euml: "Ë",
  Igrave: "Ì",
  Iacute: "Í",
  Icirc: "Î",
  Iuml: "Ï",
  ETH: "Ð",
  Ntilde: "Ñ",
  Ograve: "Ò",
  Oacute: "Ó",
  Ocirc: "Ô",
  Otilde: "Õ",
  Ouml: "Ö",
  times: "×",
  Oslash: "Ø",
  Ugrave: "Ù",
  Uacute: "Ú",
  Ucirc: "Û",
  Uuml: "Ü",
  Yacute: "Ý",
  THORN: "Þ",
  szlig: "ß",
  agrave: "à",
  aacute: "á",
  acirc: "â",
  atilde: "ã",
  auml: "ä",
  aring: "å",
  aelig: "æ",
  ccedil: "ç",
  egrave: "è",
  eacute: "é",
  ecirc: "ê",
  euml: "ë",
  igrave: "ì",
  iacute: "í",
  icirc: "î",
  iuml: "ï",
  eth: "ð",
  ntilde: "ñ",
  ograve: "ò",
  oacute: "ó",
  ocirc: "ô",
  otilde: "õ",
  ouml: "ö",
  divide: "÷",
  oslash: "ø",
  ugrave: "ù",
  uacute: "ú",
  ucirc: "û",
  uuml: "ü",
  yacute: "ý",
  thorn: "þ",
  yuml: "ÿ",
  OElig: "Œ",
  oelig: "œ",
  Scaron: "Š",
  scaron: "š",
  Yuml: "Ÿ",
  fnof: "ƒ",
  Alpha: "Α",
  Beta: "Β",
  Gamma: "Γ",
  Delta: "Δ",
  Epsilon: "Ε",
  Zeta: "Ζ",
  Eta: "Η",
  Theta: "Θ",
  Iota: "Ι",
  Kappa: "Κ",
  Lambda: "Λ",
  Mu: "Μ",
  Nu: "Ν",
  Xi: "Ξ",
  Omicron: "Ο",
  Pi: "Π",
  Rho: "Ρ",
  Sigma: "Σ",
  Tau: "Τ",
  Upsilon: "Υ",
  Phi: "Φ",
  Chi: "Χ",
  Psi: "Ψ",
  Omega: "Ω",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  omicron: "ο",
  pi: "π",
  rho: "ρ",
  sigmaf: "ς",
  sigma: "σ",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  larr: "←",
  uarr: "↑",
  rarr: "→",
  darr: "↓",
  harr: "↔",
  crarr: "↵",
  lArr: "⇐",
  uArr: "⇑",
  rArr: "⇒",
  dArr: "⇓",
  hArr: "⇔",
  forall: "∀",
  part: "∂",
  exist: "∃",
  empty: "∅",
  nabla: "∇",
  isin: "∈",
  notin: "∉",
  ni: "∋",
  prod: "∏",
  sum: "∑",
  minus: "−",
  lowast: "∗",
  radic: "√",
  prop: "∝",
  infin: "∞",
  ang: "∠",
  and: "∧",
  or: "∨",
  cap: "∩",
  cup: "∪",
  int: "∫",
  there4: "∴",
  sim: "∼",
  cong: "≅",
  asymp: "≈",
  ne: "≠",
  equiv: "≡",
  le: "≤",
  ge: "≥",
  sub: "⊂",
  sup: "⊃",
  nsub: "⊄",
  sube: "⊆",
  supe: "⊇",
  oplus: "⊕",
  otimes: "⊗",
  perp: "⊥",
  sdot: "⋅",
  lceil: "⌈",
  rceil: "⌉",
  lfloor: "⌊",
  rfloor: "⌋",
  loz: "◊",
  spades: "♠",
  clubs: "♣",
  hearts: "♥",
  diams: "♦",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  dagger: "†",
  Dagger: "‡",
  bull: "•",
  permil: "‰",
  prime: "′",
  Prime: "″",
  lsaquo: "‹",
  rsaquo: "›",
  trade: "™",
  euro: "€",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#(?:x|X)[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      if (
        Number.isFinite(code) &&
        code > 0 &&
        code <= 0x10ffff &&
        !(code >= 0xd800 && code <= 0xdfff)
      ) {
        return String.fromCodePoint(code);
      }
      return match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      if (
        Number.isFinite(code) &&
        code > 0 &&
        code <= 0x10ffff &&
        !(code >= 0xd800 && code <= 0xdfff)
      ) {
        return String.fromCodePoint(code);
      }
      return match;
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

/** Extract compact plain text from HTML for indexing and snippet generation. */
export function htmlToPlainText(html: string): string {
  if (!html) return "";
  let text: string;
  if (UNICODE_WHITESPACE_RE.test(html)) {
    text = html.replace(HTML_TOKEN_RE, (_match, script, br, block) =>
      script ? " " : br ? "\n" : block ? "\n" : " ",
    );
    if (text.includes("&")) text = decodeEntities(text);
    return text.replace(/\s+/g, " ").trim();
  }
  text = html.replace(HTML_STRIP_RE, " ");
  if (text.includes("&")) text = decodeEntities(text).replace(/\s+/g, " ");
  return text.trim();
}

/** Fold case, width and common Western diacritics into a search-normalized form. */
export function normalizeText(text: string): string {
  if (ASCII_RE.test(text)) return text.toLowerCase();
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ßæœøłđ]/g, (char) => SHARP_S_REPLACEMENTS[char]!);
  if (FOLD_STABLE_RE.test(normalized)) return normalized;
  return normalized
    .normalize("NFD")
    .replace(COMBINING_DIACRITICS_RE, "")
    .normalize("NFC");
}

export function containsCjk(text: string): boolean {
  return CJK_SCRIPT_RE.test(text);
}

const segmenters = new Map<string, Intl.Segmenter>();

function getSegmenter(locale: string): Intl.Segmenter {
  let segmenter = segmenters.get(locale);
  if (!segmenter) {
    segmenter = new Intl.Segmenter(locale, { granularity: "word" });
    segmenters.set(locale, segmenter);
  }
  return segmenter;
}

function addCjkRun(run: string, tokens: string[]): void {
  let locale = "zh";
  if (HANGUL_RE.test(run)) locale = "ko";
  else if (KANA_RE.test(run)) locale = "ja";
  const segmenter = getSegmenter(locale);
  for (const segment of segmenter.segment(run)) {
    if (!segment.isWordLike) continue;
    const word = segment.segment;
    if (!word) continue;
    tokens.push(word);
    const chars = Array.from(word);
    if (chars.length >= 3) {
      for (let i = 0; i + 1 < chars.length; i++) {
        tokens.push(chars[i]! + chars[i + 1]!);
      }
    }
  }
}

function addCjkIndexTokens(run: string, push: (token: string) => void, includeSingle: boolean): void {
  if (includeSingle) {
    for (const char of run) push(char);
  }
  if (/[\uD800-\uDFFF]/.test(run)) {
    const chars = Array.from(run);
    for (let i = 0; i + 1 < chars.length; i++) {
      push(chars[i]! + chars[i + 1]!);
    }
    return;
  }
  for (let i = 0; i + 1 < run.length; i++) {
    push(run.slice(i, i + 2));
  }
}

interface TechTokenSpan {
  start: number;
  end: number;
  token: string;
}

/** Extract shared technical composite tokens (C++, .NET, node.js, gpt-4o, HTTP/2). */
function extractTechTokens(normalized: string): TechTokenSpan[] {
  if (!TECH_TOKEN_PRESCAN_RE.test(normalized)) return [];
  const hasHyphenTech = normalized.includes("-") && /-\d/.test(normalized);
  if (
    !hasHyphenTech &&
    !normalized.includes("+") &&
    !normalized.includes("#") &&
    !normalized.includes("*") &&
    !normalized.includes("/") &&
    !normalized.includes(".js") &&
    !normalized.includes(".net")
  ) {
    return [];
  }
  const spans: TechTokenSpan[] = [];
  for (const match of normalized.matchAll(TECH_TOKEN_RE)) {
    const token = match[0];
    if (!token) continue;
    const start = match.index ?? 0;
    spans.push({ start, end: start + token.length, token });
  }
  return spans;
}

function emitPlainQueryChunk(chunk: string, push: (token: string) => void): void {
  for (const match of chunk.matchAll(ALNUM_RUN_RE)) {
    const run = match[0];
    if (!CJK_SCRIPT_RE.test(run)) {
      push(run);
      continue;
    }
    for (const part of run.split(CJK_RUN_SPLIT_RE)) {
      if (!part) continue;
      if (CJK_RUN_ONLY_RE.test(part)) {
        const tokens: string[] = [];
        addCjkRun(part, tokens);
        for (const token of tokens) push(token);
      } else {
        push(part);
      }
    }
  }
}

function tokenizeIndexNormalized(
  normalized: string,
  needCjk: boolean,
  latinMode: "none" | "ascii" | "unicode",
  includeSingleCjk: boolean,
): string[] {
  const tokens: string[] = [];
  const counts = new Map<string, number>();
  const push = (token: string): void => {
    const count = counts.get(token) ?? 0;
    if (count >= INDEX_TOKEN_FREQUENCY_CAP) return;
    counts.set(token, count + 1);
    tokens.push(token);
  };
  const emitPlain = (chunk: string): void => {
    if (!chunk) return;
    if (latinMode === "ascii") {
      for (const token of chunk.split(/[^a-z0-9]+/)) {
        if (token) push(token);
      }
    } else if (latinMode === "unicode") {
      for (const match of chunk.matchAll(ALNUM_RUN_RE)) {
        const run = match[0];
        if (!CJK_SCRIPT_RE.test(run)) {
          push(run);
        } else {
          for (const part of run.split(CJK_RUN_SPLIT_RE)) {
            if (part && !CJK_RUN_ONLY_RE.test(part)) push(part);
          }
        }
      }
    }
  };
  if (latinMode !== "none") {
    const techSpans = extractTechTokens(normalized);
    let pos = 0;
    for (const span of techSpans) {
      if (span.start > pos) emitPlain(normalized.slice(pos, span.start));
      push(span.token);
      pos = span.end;
    }
    if (pos < normalized.length) emitPlain(normalized.slice(pos));
  }
  if (needCjk) {
    for (const match of normalized.matchAll(CJK_RUN_ALL_RE)) {
      addCjkIndexTokens(match[0], push, includeSingleCjk);
    }
  }
  return tokens;
}

/** Multilingual tokenizer: CJK word segmentation + 2-grams, Latin words folded. */
export function tokenizeMultilingual(text: string, _opts?: { isQuery?: boolean }): string[] {
  const normalized = normalizeText(text);
  const tokens: string[] = [];
  const techSpans = extractTechTokens(normalized);
  let pos = 0;
  for (const span of techSpans) {
    if (span.start > pos) emitPlainQueryChunk(normalized.slice(pos, span.start), (token) => tokens.push(token));
    tokens.push(span.token);
    pos = span.end;
  }
  if (pos < normalized.length) emitPlainQueryChunk(normalized.slice(pos), (token) => tokens.push(token));
  return tokens;
}

interface NormalizedPhrase {
  raw: string;
  compact: string | null;
}

function normalizeQueryPhrase(text: string): NormalizedPhrase | null {
  const raw = normalizeText(text).replace(/\s+/g, " ").trim();
  if (!raw) return null;
  const compact = containsCjk(raw) && /\s/.test(raw) ? raw.replace(/\s+/g, "") : null;
  return { raw, compact };
}

const QUOTE_PAIRS: Record<string, string> = {
  '"': '"',
  "“": "”",
  "「": "」",
};

interface ParsedQueryInput {
  text: string;
  quoted: string[];
}

/** Minimal non-recursive quote parser: quotes become phrase constraints, inner text stays searchable. */
function parseQueryInput(query: string): ParsedQueryInput {
  let text = "";
  const quoted: string[] = [];
  const closingQuotes = new Set(Object.values(QUOTE_PAIRS));
  let index = 0;
  while (index < query.length) {
    const char = query[index]!;
    const closer = QUOTE_PAIRS[char];
    if (closer !== undefined) {
      const end = query.indexOf(closer, index + 1);
      if (end !== -1) {
        const inner = query.slice(index + 1, end);
        if (inner.trim()) {
          quoted.push(inner);
          text += ` ${inner}`;
        } else {
          text += " ";
        }
        index = end + 1;
        continue;
      }
      // Unmatched quote characters are punctuation and are dropped.
      index += 1;
      continue;
    }
    if (closingQuotes.has(char)) {
      index += 1;
      continue;
    }
    text += char;
    index += 1;
  }
  return { text: text.replace(/\s+/g, " ").trim(), quoted };
}

/** Strip paired query quote characters for the server `search=` parameter. */
export function normalizeSearchQueryForServer(query: string): string {
  return parseQueryInput(query).text;
}

function isSingleCjkTerm(term: string): boolean {
  const chars = Array.from(term);
  return chars.length === 1 && containsCjk(chars[0]!);
}

interface SnippetWindow {
  start: number;
  end: number;
  phraseHits: number;
  distinctTerms: number;
  hits: number;
}

function foldedWithMap(text: string): { folded: string; map: number[] } {
  const chars = Array.from(text);
  const whole = normalizeText(text);
  const wholeChars = Array.from(whole);
  if (wholeChars.length === chars.length) {
    const map: number[] = [];
    for (let i = 0; i < wholeChars.length; i++) {
      const frag = wholeChars[i]!;
      for (let j = 0; j < frag.length; j++) map.push(i);
    }
    return { folded: whole, map };
  }
  let folded = "";
  const map: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    const frag = normalizeText(chars[i]!);
    if (!frag) continue;
    folded += frag;
    for (let j = 0; j < frag.length; j++) map.push(i);
  }
  return { folded, map };
}

interface SnippetOptions {
  maxSnippets: number;
  snippetChars: number;
  phrases?: string[];
  fallbackTerms?: string[];
}

interface SnippetOccurrence {
  start: number;
  end: number;
  tier: 1 | 2 | 3;
  termKey: string;
}

function findTermOccurrences(
  viewFolded: string,
  viewMap: number[],
  term: string,
  tier: 1 | 2 | 3,
  termKey: string,
  occurrences: Map<string, SnippetOccurrence>,
): void {
  let index = viewFolded.indexOf(term);
  while (index !== -1) {
    const start = viewMap[index];
    const end = viewMap[index + term.length - 1];
    if (start !== undefined && end !== undefined) {
      const positionKey = `${start}:${end + 1}`;
      const existing = occurrences.get(positionKey);
      if (!existing || tier < existing.tier) {
        occurrences.set(positionKey, { start, end: end + 1, tier, termKey });
      }
    }
    index = viewFolded.indexOf(term, index + Math.max(1, term.length));
  }
}

/** Extract keyword-in-context snippets from plain text without splitting surrogate pairs. */
export function extractSnippets(
  plainText: string,
  queryTerms: string[],
  opts: SnippetOptions,
): string[] {
  if (!plainText || opts.maxSnippets <= 0 || opts.snippetChars <= 0) return [];
  const terms = [...new Set(queryTerms.map(normalizeText).filter((term) => term.length > 0))];
  const phrases = (opts.phrases ?? [])
    .map(normalizeQueryPhrase)
    .filter((phrase): phrase is NormalizedPhrase => phrase !== null && Array.from(phrase.raw).length >= 2);
  const fallbackTerms = [...new Set((opts.fallbackTerms ?? []).map(normalizeText).filter((term) => term.length > 0))];
  if (terms.length === 0 && phrases.length === 0 && fallbackTerms.length === 0) return [];

  const chars = Array.from(plainText);
  const { folded, map } = foldedWithMap(plainText);
  let compactView: { folded: string; map: number[] } | null = null;
  const getCompactView = (): { folded: string; map: number[] } => {
    if (compactView) return compactView;
    let compact = "";
    const compactMap: number[] = [];
    for (let i = 0; i < folded.length; i++) {
      const ch = folded[i]!;
      if (/\s/.test(ch)) continue;
      compact += ch;
      compactMap.push(map[i]!);
    }
    compactView = { folded: compact, map: compactMap };
    return compactView;
  };

  const occurrences = new Map<string, SnippetOccurrence>();
  for (const phrase of phrases) {
    if (containsCjk(phrase.raw)) {
      const view = getCompactView();
      findTermOccurrences(
        view.folded,
        view.map,
        phrase.raw.replace(/\s+/g, ""),
        1,
        `p:${phrase.raw}`,
        occurrences,
      );
    } else {
      findTermOccurrences(folded, map, phrase.raw, 1, `p:${phrase.raw}`, occurrences);
    }
  }

  const hasNonSingleCjk = terms.some((term) => !isSingleCjkTerm(term));
  const excludeSingleCjk = phrases.length > 0 || hasNonSingleCjk;
  const coreTerms = excludeSingleCjk ? terms.filter((term) => !isSingleCjkTerm(term)) : terms;
  for (const term of coreTerms) {
    findTermOccurrences(folded, map, term, 2, `t:${term}`, occurrences);
  }

  if (occurrences.size === 0) {
    for (const term of fallbackTerms) {
      if (isSingleCjkTerm(term)) continue;
      findTermOccurrences(folded, map, term, 3, `f:${term}`, occurrences);
    }
  }
  if (occurrences.size === 0) return [];

  const sortedOccurrences = [...occurrences.values()].sort(
    (a, b) => a.start - b.start || b.end - a.end || a.tier - b.tier,
  );

  interface Cluster {
    firstStart: number;
    lastEnd: number;
    hits: number;
    phraseHits: number;
    terms: Set<string>;
  }
  const clusters: Cluster[] = [];
  for (const occ of sortedOccurrences) {
    const last = clusters[clusters.length - 1];
    if (last && occ.end - last.firstStart <= opts.snippetChars) {
      last.lastEnd = Math.max(last.lastEnd, occ.end);
      last.hits += 1;
      if (occ.tier === 1) last.phraseHits += 1;
      last.terms.add(occ.termKey);
    } else {
      const cluster: Cluster = {
        firstStart: occ.start,
        lastEnd: occ.end,
        hits: 1,
        phraseHits: occ.tier === 1 ? 1 : 0,
        terms: new Set([occ.termKey]),
      };
      clusters.push(cluster);
    }
  }

  const windows: SnippetWindow[] = [];
  for (const cluster of clusters) {
    const span = Math.min(opts.snippetChars, Math.max(1, cluster.lastEnd - cluster.firstStart));
    let start = cluster.lastEnd - span;
    if (start > cluster.firstStart) start = cluster.firstStart;
    if (start < 0) start = 0;
    const centered = cluster.firstStart - Math.floor((opts.snippetChars - span) / 2);
    if (centered >= 0 && centered + opts.snippetChars <= chars.length) {
      start = centered;
    } else if (centered < 0) {
      start = 0;
    } else {
      start = Math.max(0, chars.length - opts.snippetChars);
    }
    const end = Math.min(chars.length, start + opts.snippetChars);
    windows.push({
      start,
      end,
      phraseHits: cluster.phraseHits,
      distinctTerms: cluster.terms.size,
      hits: cluster.hits,
    });
  }

  const ranked = [...windows].sort(
    (a, b) =>
      b.phraseHits - a.phraseHits ||
      b.distinctTerms - a.distinctTerms ||
      b.hits - a.hits ||
      a.start - b.start,
  );
  const selected: SnippetWindow[] = [];
  for (const candidate of ranked) {
    if (selected.length >= opts.maxSnippets) break;
    const overlaps = selected.some(
      (chosen) => candidate.start < chosen.end && candidate.end > chosen.start,
    );
    if (!overlaps) selected.push(candidate);
  }
  selected.sort((a, b) => a.start - b.start);

  const snippets: string[] = [];
  for (const window of selected) {
    const prefix = window.start > 0 ? "..." : "";
    const suffix = window.end < chars.length ? "..." : "";
    const available = Math.max(1, opts.snippetChars - prefix.length - suffix.length);
    let end = window.end;
    if (end - window.start > available) {
      end = window.start + available;
    }
    const body = chars.slice(window.start, end).join("");
    const snippet = `${prefix}${body}${window.end < chars.length ? "..." : ""}`.trim();
    if (snippet && !snippets.includes(snippet)) snippets.push(snippet);
  }
  return snippets;
}

/** Classic reciprocal rank fusion for ranked id lists (1-based ranks). */
export function reciprocalRankFusion<K extends string | number>(
  rankedLists: K[][],
  k = 60,
): Map<K, number> {
  const scores = new Map<K, number>();
  for (const list of rankedLists) {
    list.forEach((id, index) => {
      const contribution = 1 / (k + index + 1);
      scores.set(id, (scores.get(id) ?? 0) + contribution);
    });
  }
  return scores;
}

export type SearchDedupeKey = "url" | "title" | "hash";

export interface SearchEntriesOptions {
  queries: string[];
  entries: Record<string, unknown>[];
  maxSnippets?: number;
  snippetChars?: number;
  recencyHalfLifeDays?: number;
  limit?: number;
  now?: number;
  excludeTerms?: string[];
  dedupeBy?: SearchDedupeKey;
}

export interface SearchHit {
  entry: Record<string, unknown>;
  score: number;
  matchedTerms: string[];
  matchedFields: string[];
  snippets: string[];
  plainContent: string;
  strongMatch: boolean;
}

export interface PerQueryStats {
  query: string;
  localHits: number;
  strongHits: number;
}

export interface SearchEntriesResult {
  hits: SearchHit[];
  totalHits: number;
  perQueryStats: PerQueryStats[];
  duplicatesRemoved?: number;
}

/** Detect paired query quotes used by zero-result hint generation. */
export function queryHasQuotedPhrases(query: string): boolean {
  return parseQueryInput(query).quoted
    .map(normalizeQueryPhrase)
    .some((phrase) => phrase !== null && Array.from(phrase.raw).length >= 2);
}

function entryIdKey(entry: Record<string, unknown>): string | null {
  const id = entry.id;
  if (typeof id === "number" && Number.isFinite(id)) return String(id);
  if (typeof id === "string" && id) return id;
  return null;
}

function tagsText(entry: Record<string, unknown>): string {
  const tags = entry.tags;
  if (!Array.isArray(tags)) return "";
  return tags
    .map((tag) => (typeof tag === "string" ? tag : String(tag ?? "")))
    .filter(Boolean)
    .join(" ");
}

function feedTitle(entry: Record<string, unknown>): string {
  const feed = entry.feed;
  if (feed !== null && typeof feed === "object" && !Array.isArray(feed)) {
    const title = (feed as Record<string, unknown>).title;
    return typeof title === "string" ? title : "";
  }
  return "";
}

function textField(entry: Record<string, unknown>, key: string): string {
  const value = entry[key];
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeDedupeUrl(raw: string): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const protocol = url.protocol.toLowerCase();
  const hostname = url.hostname.toLowerCase();
  let port = url.port;
  if (port === "80" || port === "443") port = "";
  const host = port ? `${hostname}:${port}` : hostname;
  let pathname = url.pathname || "/";
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.replace(/\/+$/, "") || "/";
  }
  const params: Array<[string, string]> = [];
  for (const [key, value] of url.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith("utm_") ||
      lower === "fbclid" ||
      lower === "gclid" ||
      lower === "mc_cid" ||
      lower === "mc_eid"
    ) {
      continue;
    }
    params.push([key, value]);
  }
  params.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  const query = params.length > 0 ? `?${new URLSearchParams(params).toString()}` : "";
  return `${protocol}//${host}${pathname}${query}`;
}

function dedupeKeyForEntry(
  entry: Record<string, unknown>,
  mode: SearchDedupeKey,
): string | null {
  if (mode === "url") {
    const url = typeof entry.url === "string" ? entry.url : "";
    return normalizeDedupeUrl(url);
  }
  if (mode === "title") {
    const title = normalizeText(textField(entry, "title")).replace(/\s+/g, " ").trim();
    return title || null;
  }
  const hash = entry.hash;
  return typeof hash === "string" && hash.length > 0 ? hash : null;
}

function normalizedUrlForIndex(raw: string): string {
  if (!raw) return "";
  try {
    const url = new URL(raw);
    let hostname = url.hostname.toLowerCase();
    if (hostname.startsWith("www.")) hostname = hostname.slice(4);
    let pathname = url.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // Keep raw pathname when percent-encoding is malformed.
    }
    return `${hostname}${pathname}`;
  } catch {
    return "";
  }
}

function normalizedFieldHasPhrase(
  field: string,
  phrase: NormalizedPhrase,
  compactField: () => string,
): boolean {
  if (field.includes(phrase.raw)) return true;
  return phrase.compact !== null && compactField().includes(phrase.compact);
}

interface NormalizedDocument {
  title: string;
  tags: string;
  feed_title: string;
  author: string;
  url: string;
  content: string;
}

function normalizedFieldMatchesTerm(field: string, term: string): boolean {
  if (!term) return false;
  if (containsCjk(term)) return field.includes(term);
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(field);
}

function normalizedFieldHasExcludePhrase(
  field: string,
  phrase: NormalizedPhrase,
): boolean {
  if (field.replace(/\s+/g, " ").includes(phrase.raw)) return true;
  return phrase.compact !== null && field.replace(/\s+/g, "").includes(phrase.compact);
}

type ExcludeMatcher =
  | { kind: "term"; token: string }
  | { kind: "phrase"; phrase: NormalizedPhrase };

function buildExcludeMatcher(term: string): ExcludeMatcher | null {
  const normalized = normalizeText(term).replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  if (containsCjk(normalized) || /\s/.test(normalized)) {
    const phrase = normalizeQueryPhrase(term);
    return phrase ? { kind: "phrase", phrase } : null;
  }
  const tokens = tokenizeMultilingual(term);
  if (tokens.length === 1 && !containsCjk(tokens[0]!)) {
    return { kind: "term", token: tokens[0]! };
  }
  const phrase = normalizeQueryPhrase(term);
  return phrase ? { kind: "phrase", phrase } : null;
}

function normalizedDocumentMatchesExclude(
  doc: NormalizedDocument,
  matcher: ExcludeMatcher,
): boolean {
  const fields = [doc.title, doc.tags, doc.feed_title, doc.author, doc.content];
  if (matcher.kind === "term") {
    return fields.some((field) => normalizedFieldMatchesTerm(field, matcher.token));
  }
  return fields.some((field) => normalizedFieldHasExcludePhrase(field, matcher.phrase));
}

/**
 * Build an in-memory BM25+ index over recalled entries and rerank all queries.
 * Data-source independent: callers supply the candidate window.
 */
export function searchEntries(opts: SearchEntriesOptions): SearchEntriesResult {
  const maxSnippets = opts.maxSnippets ?? 2;
  const snippetChars = opts.snippetChars ?? 160;
  const halfLife = opts.recencyHalfLifeDays ?? 0;
  const now = opts.now ?? Date.now();
  const excludeMatchers = (opts.excludeTerms ?? [])
    .map(buildExcludeMatcher)
    .filter((matcher): matcher is ExcludeMatcher => matcher !== null);

  const byKey = new Map<string, Record<string, unknown>>();
  const documents: Array<{
    id: string;
    title: string;
    tags: string;
    feed_title: string;
    author: string;
    url: string;
    content: string;
  }> = [];
  const plainContentByKey = new Map<string, string>();
  const normalizedByKey = new Map<string, NormalizedDocument>();
  const compactContentCache = new Map<string, string>();
  const seenIds = new Set<string>();

  for (const entry of opts.entries) {
    const key = entryIdKey(entry);
    if (key === null || seenIds.has(key)) continue;
    seenIds.add(key);
    byKey.set(key, entry);
    let plainContent = htmlToPlainText(textField(entry, "content"));
    if (!plainContent) {
      plainContent = htmlToPlainText(textField(entry, "original_content"));
    }
    plainContentByKey.set(key, plainContent);
    const title = normalizeText(textField(entry, "title"));
    const tags = normalizeText(tagsText(entry));
    const feed_title = normalizeText(feedTitle(entry));
    const author = normalizeText(textField(entry, "author"));
    const url = normalizeText(normalizedUrlForIndex(textField(entry, "url")));
    const content = normalizeText(plainContent);
    normalizedByKey.set(key, { title, tags, feed_title, author, url, content });
    const indexContent =
      content.length > SEARCH_INDEX_CONTENT_LIMIT
        ? `${content.slice(0, SEARCH_INDEX_HEAD_TAIL)} ${content.slice(-SEARCH_INDEX_HEAD_TAIL)}`
        : content;
    documents.push({
      id: key,
      title,
      tags,
      feed_title,
      author,
      url,
      content: indexContent,
    });
  }
  const perQueryStats: PerQueryStats[] = opts.queries.map((query) => ({
    query,
    localHits: 0,
    strongHits: 0,
  }));
  if (documents.length === 0 || opts.queries.length === 0) {
    return { hits: [], totalHits: 0, perQueryStats };
  }

  const queryPlans = opts.queries.map((query) => {
    const parsed = parseQueryInput(query);
    const queryTokens = [...new Set(tokenizeMultilingual(parsed.text))];
    const quotedPhrases = parsed.quoted
      .map(normalizeQueryPhrase)
      .filter(
        (phrase): phrase is NormalizedPhrase =>
          phrase !== null && Array.from(phrase.raw).length >= 2,
      );
    const softPhrase =
      quotedPhrases.length > 0
        ? null
        : (() => {
            const phrase = normalizeQueryPhrase(parsed.text);
            return phrase && Array.from(phrase.raw).length >= 2 ? phrase : null;
          })();
    return { queryTokens, quotedPhrases, softPhrase };
  });
  const cjkQueryTokens = queryPlans.some((plan) =>
    plan.queryTokens.some((token) => containsCjk(token)),
  );
  const nonCjkTokens = queryPlans
    .flatMap((plan) => plan.queryTokens)
    .filter((token) => !containsCjk(token));
  const latinMode: "none" | "ascii" | "unicode" =
    nonCjkTokens.length === 0
      ? "none"
      : nonCjkTokens.every((token) => !/[^\x00-\x7F]/.test(token))
        ? "ascii"
        : "unicode";
  const includeSingleCjk = queryPlans.some(
    (plan) => plan.queryTokens.length > 0 && plan.queryTokens.every(isSingleCjkTerm),
  );

  const index = new MiniSearch<{
    id: string;
    title: string;
    tags: string;
    feed_title: string;
    author: string;
    url: string;
    content: string;
  }>({
    fields: [...SEARCH_FIELDS],
    storeFields: [],
    tokenize: (text) => tokenizeIndexNormalized(text, cjkQueryTokens, latinMode, includeSingleCjk),
    processTerm: (term) => term,
  });
  index.addAll(documents);

  interface Accumulated {
    baseScore: number;
    terms: Set<string>;
    fields: Set<string>;
    phrases: Set<string>;
    fallbackTerms: Set<string>;
    strong: boolean;
  }
  const accumulated = new Map<string, Accumulated>();
  const rankedLists: string[][] = [];

  for (let planIndex = 0; planIndex < queryPlans.length; planIndex++) {
    const plan = queryPlans[planIndex]!;
    const { queryTokens, quotedPhrases, softPhrase } = plan;
    if (queryTokens.length === 0) continue;
    let results: SearchResult[];
    try {
      results = index.search(queryTokens.join(" "), {
        fields: [...SEARCH_FIELDS],
        boost: FIELD_BOOSTS,
        prefix: (term) => LATIN_PREFIX_RE.test(term),
        fuzzy: (term) => (LATIN_FUZZY_RE.test(term) ? 0.2 : false),
        combineWith: "OR",
        tokenize: (text) => text.split(/\s+/).filter(Boolean),
        processTerm: (term) => term,
      });
    } catch {
      results = [];
    }
    if (results.length === 0) continue;

    const totalTokens = queryTokens.length;
    const rankedCandidates: Array<{
      key: string;
      resultIndex: number;
      rankingScore: number;
      calibrated: number;
      result: SearchResult;
      matchedTokens: string[];
      phraseMatched: boolean;
      coverageFactor: number;
      strong: boolean;
    }> = [];

    results.forEach((result, resultIndex) => {
      const key = String(result.id);
      const matchedSet = new Set(result.queryTerms);
      let matchedTokens = queryTokens.filter((term) => matchedSet.has(term));
      if (matchedTokens.length === 0) return;

      const doc = normalizedByKey.get(key);
      if (
        doc &&
        excludeMatchers.length > 0 &&
        excludeMatchers.some((matcher) => normalizedDocumentMatchesExclude(doc, matcher))
      ) {
        return;
      }

      const contentCompact = (): string => {
        let compact = compactContentCache.get(key);
        if (compact === undefined) {
          compact = doc ? doc.content.replace(/\s+/g, "") : "";
          compactContentCache.set(key, compact);
        }
        return compact;
      };
      const fieldHasPhrase = (field: string, phrase: NormalizedPhrase): boolean =>
        normalizedFieldHasPhrase(field, phrase, () => field.replace(/\s+/g, ""));

      let phraseMatched = false;
      let phraseBoost = 1;
      if (quotedPhrases.length > 0) {
        if (!doc) return;
        let allMatched = true;
        let titleHit = false;
        for (const quotedPhrase of quotedPhrases) {
          const headerHit =
            fieldHasPhrase(doc.title, quotedPhrase) ||
            fieldHasPhrase(doc.tags, quotedPhrase) ||
            fieldHasPhrase(doc.feed_title, quotedPhrase);
          if (headerHit) {
            titleHit = true;
            continue;
          }
          if (!normalizedFieldHasPhrase(doc.content, quotedPhrase, contentCompact)) {
            allMatched = false;
            break;
          }
        }
        if (!allMatched) return;
        phraseMatched = true;
        phraseBoost = titleHit ? 1.6 : 1.25;
      } else if (softPhrase && doc) {
        const titleHit =
          fieldHasPhrase(doc.title, softPhrase) ||
          fieldHasPhrase(doc.tags, softPhrase) ||
          fieldHasPhrase(doc.feed_title, softPhrase);
        if (titleHit) {
          phraseMatched = true;
          phraseBoost = 1.6;
        } else if (normalizedFieldHasPhrase(doc.content, softPhrase, contentCompact)) {
          phraseMatched = true;
          phraseBoost = 1.25;
        }
      }

      if (phraseMatched) matchedTokens = queryTokens;
      if (totalTokens >= 2 && !phraseMatched && matchedTokens.every(isSingleCjkTerm)) {
        return;
      }

      const coverage = matchedTokens.length / totalTokens;
      const effectiveCoverage = phraseMatched ? 1 : coverage;
      const coverageFactor =
        totalTokens >= 2
          ? effectiveCoverage >= 1
            ? 1
            : 0.25 * effectiveCoverage * effectiveCoverage
          : 1;
      const baseAdjusted = result.score * phraseBoost;
      const rankingScore = baseAdjusted * coverageFactor;
      const saturated = baseAdjusted / (baseAdjusted + SCORE_SATURATION_K);
      const calibrated =
        coverageFactor >= 1
          ? STRONG_SCORE_FLOOR + STRONG_SCORE_SPAN * saturated
          : saturated * coverageFactor;
      rankedCandidates.push({
        key,
        resultIndex,
        rankingScore,
        calibrated,
        result,
        matchedTokens,
        phraseMatched,
        coverageFactor,
        strong: effectiveCoverage >= 1,
      });
    });

    if (rankedCandidates.length === 0) continue;
    const stats = perQueryStats[planIndex]!;
    stats.localHits = rankedCandidates.length;
    stats.strongHits = rankedCandidates.filter((candidate) => candidate.strong).length;
    rankedCandidates.sort(
      (a, b) => b.rankingScore - a.rankingScore || a.resultIndex - b.resultIndex,
    );
    rankedLists.push(rankedCandidates.map((candidate) => candidate.key));

    for (const candidate of rankedCandidates) {
      let acc = accumulated.get(candidate.key);
      if (!acc) {
        acc = {
          baseScore: 0,
          terms: new Set(),
          fields: new Set(),
          phrases: new Set(),
          fallbackTerms: new Set(),
          strong: false,
        };
        accumulated.set(candidate.key, acc);
      }
      acc.baseScore += candidate.calibrated;
      for (const term of candidate.matchedTokens) acc.terms.add(term);
      if (candidate.phraseMatched) {
        if (quotedPhrases.length > 0) {
          for (const quotedPhrase of quotedPhrases) acc.phrases.add(quotedPhrase.raw);
        } else if (softPhrase) {
          acc.phrases.add(softPhrase.raw);
        }
      }
      for (const term of candidate.result.terms) acc.fallbackTerms.add(term);
      for (const fields of Object.values(candidate.result.match)) {
        for (const field of fields) acc.fields.add(field);
      }
      acc.strong = acc.strong || candidate.strong;
    }
  }

  if (accumulated.size === 0) return { hits: [], totalHits: 0, perQueryStats };

  const rrfScores = reciprocalRankFusion(rankedLists);
  const hits: SearchHit[] = [];
  const snippetMetaByKey = new Map<string, { phrases: string[]; fallbackTerms: string[] }>();
  for (const [key, acc] of accumulated.entries()) {
    const entry = byKey.get(key)!;
    let score = acc.baseScore + (rrfScores.get(key) ?? 0);
    if (halfLife > 0) {
      const timestamp = parseTimestamp(entry.published_at);
      if (timestamp !== null) {
        const ageDays = Math.max(0, (now - timestamp) / 86_400_000);
        score *= 0.5 + 0.5 * Math.pow(0.5, ageDays / halfLife);
      }
    }
    const matchedFields = SEARCH_FIELDS.filter((field) => acc.fields.has(field));
    const matchedTerms = [...acc.terms];
    const plainContent = plainContentByKey.get(key) ?? "";
    snippetMetaByKey.set(key, {
      phrases: [...acc.phrases],
      fallbackTerms: [...acc.fallbackTerms],
    });
    hits.push({
      entry,
      score,
      matchedTerms,
      matchedFields,
      snippets: [],
      plainContent,
      strongMatch: acc.strong,
    });
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aTime = parseTimestamp(a.entry.published_at) ?? Number.NEGATIVE_INFINITY;
    const bTime = parseTimestamp(b.entry.published_at) ?? Number.NEGATIVE_INFINITY;
    if (bTime !== aTime) return bTime - aTime;
    const aId = a.entry.id;
    const bId = b.entry.id;
    if (typeof aId === "number" && typeof bId === "number") return aId - bId;
    return String(aId ?? "").localeCompare(String(bId ?? ""));
  });
  const totalHits = hits.length;
  let dedupedHits = hits;
  let duplicatesRemoved = 0;
  if (opts.dedupeBy) {
    const seen = new Set<string>();
    dedupedHits = [];
    for (const hit of hits) {
      const key = dedupeKeyForEntry(hit.entry, opts.dedupeBy);
      if (key !== null) {
        if (seen.has(key)) {
          duplicatesRemoved += 1;
          continue;
        }
        seen.add(key);
      }
      dedupedHits.push(hit);
    }
  }
  const selectedHits =
    opts.limit !== undefined
      ? dedupedHits.slice(0, Math.max(0, opts.limit))
      : dedupedHits;
  for (const hit of selectedHits) {
    const key = entryIdKey(hit.entry);
    const meta = key !== null ? snippetMetaByKey.get(key) : undefined;
    const snippetTerms =
      hit.matchedTerms.length > 0
        ? hit.matchedTerms
        : tokenizeMultilingual(opts.queries[0] ?? "");
    hit.snippets = extractSnippets(hit.plainContent, snippetTerms, {
      maxSnippets,
      snippetChars,
      phrases: meta?.phrases,
      fallbackTerms: meta?.fallbackTerms,
    });
  }
  return {
    hits: selectedHits,
    totalHits,
    perQueryStats,
    ...(opts.dedupeBy ? { duplicatesRemoved } : {}),
  };
}
