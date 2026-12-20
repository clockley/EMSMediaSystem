// API.Bible JSON contains nested paragraphs, character styles, and verse markers.
// Never parse displayed numerals out of Scripture or inject provider HTML into EMS.

export const RESTRICTED_KJV_COUNTRIES = new Set(
  "GB IM JE GG AI BM IO VG KY FK GI MS PN SH GS TC".split(" "),
);

const OT_BOOK_IDS = new Set([
  "GEN", "EXO", "LEV", "NUM", "DEU", "JOS", "JDG", "RUT", "1SA", "2SA",
  "1KI", "2KI", "1CH", "2CH", "EZR", "NEH", "EST", "JOB", "PSA", "PRO",
  "ECC", "SNG", "ISA", "JER", "LAM", "EZK", "DAN", "HOS", "JOL", "AMO",
  "OBA", "JON", "MIC", "NAM", "HAB", "ZEP", "HAG", "ZEC", "MAL",
]);

const NT_BOOK_IDS = new Set([
  "MAT", "MRK", "LUK", "JHN", "ACT", "ROM", "1CO", "2CO", "GAL", "EPH",
  "PHP", "COL", "1TH", "2TH", "1TI", "2TI", "TIT", "PHM", "HEB", "JAS",
  "1PE", "2PE", "1JN", "2JN", "3JN", "JUD", "REV",
]);

function trimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function isAuthorizedVersionKjv(bible) {
  const abbrs = [trimmedString(bible?.abbreviation), trimmedString(bible?.abbreviationLocal)].filter(Boolean);
  const names = [trimmedString(bible?.name), trimmedString(bible?.nameLocal)].filter(Boolean);
  if (
    abbrs.some((abbr) => /^(?:NKJV|MKJV|KJ21|RKJV)/i.test(abbr)) ||
    names.some((name) => /\bnew king james\b/i.test(name))
  ) {
    return false;
  }
  return (
    abbrs.some((abbr) => /^(?:(?:ENG)?KJV|KJA|AV(?:$|[^A-Z]))/i.test(abbr)) ||
    names.some((name) => /^(?:the )?(?:holy bible,? )?(?:king james|authori[sz]ed(?: \(king james\))? version)\b/i.test(name))
  );
}

function parseVerseSpan(rawId, chapterId) {
  if (typeof rawId !== "string") throw new Error("Invalid verse identifier");
  const trimmed = rawId.trim();
  const parts = trimmed.split("-");
  if (parts.length < 1 || parts.length > 2) throw new Error("Unsupported verse span");

  // Verse tags use USX sid ("GEN 1:1") while text nodes use verseId
  // ("GEN.1.1"). Strip only prefixes belonging to the requested chapter.
  const prefixes = [chapterId + ".", chapterId.replace(".", " ") + ":"];
  const parseEndpoint = (token) => {
    const prefix = prefixes.find((value) => token.startsWith(value));
    const local = prefix ? token.slice(prefix.length) : token;
    const match = /^([1-9]\d{0,2})[a-z]?$/i.exec(local);
    if (!match) throw new Error("Unsupported verse number");
    return Number(match[1]);
  };

  const start = parseEndpoint(parts[0]);
  const end = parts.length === 2 ? parseEndpoint(parts[1]) : start;
  if (end < start || end - start > 50) throw new Error("Invalid verse range");
  return { start, end };
}

export function chapterRows(data, chapterId) {
  if (data?.id !== chapterId || !Array.isArray(data.content)) {
    throw new Error("Invalid chapter");
  }
  const rows = [];
  let current = null;

  function selectVerse(rawId) {
    const { start, end } = parseVerseSpan(rawId, chapterId);
    if (current && start < current.verseNumber) throw new Error("Unordered verses");
    if (current && current.verseNumber === start) {
      if (end > (current.verseEnd ?? start)) current.verseEnd = end;
      return;
    }
    current = {
      verse: start,
      verseNumber: start,
      ...(end > start ? { verseEnd: end } : {}),
      text: "",
    };
    rows.push(current);
  }

  function visit(node, depth = 0) {
    if (!node || depth > 28) throw new Error("Invalid chapter content");
    if (node.name === "verse") {
      if (node.attrs?.sid) {
        selectVerse(String(node.attrs.sid));
      } else if (node.attrs?.number != null) {
        selectVerse(chapterId + "." + String(node.attrs.number));
      }
      return;
    }
    if (node.name === "note" || node.name === "chapter") return;
    if (node.attrs?.verseId) selectVerse(String(node.attrs.verseId));
    if (node.type === "text" && typeof node.text === "string") {
      if (current) {
        current.text += node.text;
      } else if (node.text.trim()) {
        // Section titles or introductory headers outside a verse when titles slip through.
        return;
      }
    } else if (Array.isArray(node.items)) {
      for (const child of node.items) visit(child, depth + 1);
      if (node.name === "para" && current?.text && !/\s$/.test(current.text)) {
        current.text += " ";
      }
    } else {
      throw new Error("Unexpected chapter format");
    }
  }

  for (const node of data.content) visit(node);
  const nonEmpty = [];
  for (const row of rows) {
    row.text = row.text.replace(/[ \t]+/g, " ").trim();
    if (row.text) nonEmpty.push(row);
  }
  if (!nonEmpty.length) throw new Error("Missing verse text");
  return nonEmpty;
}

export function bookMetadata(data) {
  if (!Array.isArray(data)) throw new Error("Invalid books");
  const books = [];
  for (const book of data) {
    const name = trimmedString(book?.name);
    if (!/^[A-Z0-9]{3}$/.test(book?.id) || !name || !Array.isArray(book.chapters)) {
      continue;
    }
    const numbers = book.chapters
      .filter((c) => /^[1-9]\d{0,2}$/.test(String(c?.number || "")) && c.id === `${book.id}.${c.number}`)
      .map((c) => Number(c.number));
    if (!numbers.length) continue;
    const testament = OT_BOOK_IDS.has(book.id)
      ? "OT"
      : NT_BOOK_IDS.has(book.id)
        ? "NT"
        : "DC";
    const nameLong = trimmedString(book.nameLong);
    const abbreviation = trimmedString(book.abbreviation) || book.id;
    const aliases = [book.id];
    if (nameLong && nameLong !== name) aliases.push(nameLong);
    books.push({
      id: books.length + 1,
      code: book.id,
      name,
      title: nameLong || name,
      abbreviation,
      testament,
      aliases,
      chapters: Math.max(...numbers),
      numbers,
    });
  }
  if (!books.length) throw new Error("Missing books");
  return books;
}

export function searchRows(data) {
  const verses = Array.isArray(data?.verses) ? data.verses : [];
  const results = [];
  for (const item of verses) {
    if (!item || typeof item !== "object") continue;
    const chapterId = String(item.chapterId || "");
    const verseId = String(item.id || item.orgId || "");
    const chapterMatch = /^([A-Z0-9]{3})\.([1-9]\d{0,2})$/.exec(chapterId);
    if (!chapterMatch) continue;
    let verse = 1;
    try {
      verse = parseVerseSpan(verseId, chapterId).start;
    } catch {
      continue;
    }
    const text = String(item.text || "").replace(/[ \t]+/g, " ").trim();
    const reference = String(item.reference || "").trim();
    if (!text || !reference) continue;
    results.push({
      bookCode: chapterMatch[1],
      chapter: Number(chapterMatch[2]),
      verse,
      reference,
      text,
    });
  }
  return results;
}

function countryAllowedByPolicy(policy, country) {
  if (!Array.isArray(policy?.countries) || policy.countries.length === 0) return false;
  if (Array.isArray(policy.excludedCountries) && country && policy.excludedCountries.includes(country)) {
    return false;
  }
  if (policy.countries.includes("*")) {
    return Boolean(country);
  }
  return Boolean(country) && policy.countries.includes(country);
}

const KNOWN_PUBLISHER_INFO_URLS = [
  { pattern: /\blockman\s+foundation\b/i, url: "https://lockman.org" },
  { pattern: /\bholman\s+bible\s+publishers?\b|\bb\s*&\s*h\s+publishing\b/i, url: "https://bhpublishinggroup.com" },
  { pattern: /\btyndale\s+house\b/i, url: "https://tyndale.com" },
  { pattern: /\bthomas\s+nelson\b|\bharpercollins\b/i, url: "https://harpercollins.com" },
  { pattern: /\bamerican\s+bible\s+society\b/i, url: "https://americanbible.org" },
];

const IGNORED_PUBLISHER_HOSTS = [
  "api.bible",
  "w3.org",
  "xmlns.com",
  "schema.org",
  "creativecommons.org",
  "localhost",
  "example.com",
  "example.org",
  "example.net",
];

const IGNORED_PUBLISHER_SUFFIXES = [
  ".local",
  ".internal",
  ".invalid",
  ".test",
  ".example",
];

function isIgnoredPublisherHost(hostname) {
  const host = hostname.toLowerCase();
  if (IGNORED_PUBLISHER_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`))) {
    return true;
  }
  return IGNORED_PUBLISHER_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function normalizePublisherUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/[.,;:!?)\]}'"<>]+$/g, "");
  if (!trimmed) return "";
  let candidate = trimmed;
  if (/^http:\/\//i.test(candidate)) {
    candidate = "https://" + candidate.slice(7);
  } else if (!/^https:\/\//i.test(candidate)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) return "";
    candidate = "https://" + candidate;
  }
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return "";
  const host = url.hostname.toLowerCase();
  if (
    !/^[a-z0-9.-]+$/.test(host) ||
    !host.includes(".") ||
    host.startsWith(".") ||
    host.endsWith(".") ||
    host.includes("..") ||
    /^\d+(?:\.\d+){3}$/.test(host) ||
    host.includes(":") ||
    isIgnoredPublisherHost(host)
  ) {
    return "";
  }
  return url.pathname === "/" && !url.search && !url.hash ? url.origin : url.toString();
}

function extractUrlFromText(text) {
  if (typeof text !== "string" || !text) return "";
  const explicitPattern = /https?:\/\/[^\s<>"'`]+/gi;
  for (const match of text.matchAll(explicitPattern)) {
    const normalized = normalizePublisherUrl(match[0]);
    if (normalized) return normalized;
  }
  const barePattern =
    /(?<![@\w./-])(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:co\.uk|org\.uk|com\.au|com\.br|org|com|net|edu|gov|bible|church|info|co|uk|us|ca|au|de|fr|es|br|nz|za|io)(?:\/[^\s<>"'`]*)?(?![a-z0-9-])/gi;
  for (const match of text.matchAll(barePattern)) {
    const normalized = normalizePublisherUrl(match[0]);
    if (normalized) return normalized;
  }
  return "";
}

function matchKnownPublisherUrl(text) {
  if (typeof text !== "string" || !text) return "";
  const match = KNOWN_PUBLISHER_INFO_URLS.find((entry) => entry.pattern.test(text));
  return match ? match.url : "";
}

export function resolvePublisherInfoUrl(bible) {
  return (
    extractUrlFromText(bible?.copyright) ||
    matchKnownPublisherUrl(bible?.copyright) ||
    extractUrlFromText(bible?.info) ||
    matchKnownPublisherUrl(bible?.info) ||
    ""
  );
}

// Keep the upstream grant for every country, independently of the requesting
// device, location and operator policy. Drop unused nested catalog metadata
// before serialization. The original names determine KJV restrictions.
export function compactCatalog(data) {
  const catalog = [];
  for (const bible of data) {
    if (typeof bible?.id !== "string" || !/^[a-f0-9]{16}-\d{2}$/.test(bible.id) || bible.type !== "text" ||
        typeof bible.abbreviation !== "string" || !bible.abbreviation.trim() ||
        typeof bible.name !== "string" || !bible.name.trim() || !Array.isArray(bible.countries)) continue;
    const grants = new Set();
    for (const entry of bible.countries) {
      if (typeof entry?.id === "string" && /^[A-Za-z]{2}$/.test(entry.id)) grants.add(entry.id.toUpperCase());
    }
    if (!grants.size) continue;
    catalog.push({
      id: bible.id, updatedAt: trimmedString(bible.updatedAt),
      abbreviation: trimmedString(bible.abbreviationLocal) || trimmedString(bible.abbreviation),
      name: trimmedString(bible.nameLocal) || trimmedString(bible.name),
      language: trimmedString(bible.language?.name) || trimmedString(bible.language?.id),
      copyright: typeof bible.copyright === "string" ? bible.copyright.trim() : "",
      infoUrl: resolvePublisherInfoUrl(bible),
      countries: [...grants].join(" "), kjv: isAuthorizedVersionKjv(bible),
    });
  }
  return catalog;
}

export function availableBibles(data, policies, country, planKind = "commercial", requestedId = null) {
  if (!Array.isArray(data)) throw new Error("Invalid catalog");
  if (!/^[A-Z]{2}$/.test(country) || country === "XX") return [];
  const starterPlan = String(planKind || "").toLowerCase() === "starter";
  const versions = [];
  for (const bible of data) {
    if (requestedId !== null && bible.id !== requestedId) continue;
    const policy = policies.find((p) => p.id === bible.id);
    if (policies.length && !policy) continue;
    // Codes are always two ASCII letters separated by spaces.
    if (!bible.countries.includes(country) || (policy && !countryAllowedByPolicy(policy, country))) continue;
    if (bible.kjv && RESTRICTED_KJV_COUNTRIES.has(country)) continue;
    const { id, updatedAt, abbreviation, name, language, copyright } = bible;
    const notice = policy?.notice.trim() || copyright;
    if (!notice) continue;
    if (requestedId !== null) return [{ id, updatedAt }];
    // API access alone does not establish public-domain status; retain attribution by default.
    const publicDomain = policy?.publicDomain === true;
    const resolvedInfoUrl = typeof bible.infoUrl === "string"
      ? bible.infoUrl.trim()
      : resolvePublisherInfoUrl(bible);
    versions.push({
      id, updatedAt, abbreviation, name, language, copyright,
      notice,
      shortText: policy?.shortText.trim() || copyright,
      infoUrl: policy?.infoUrl.trim() || resolvedInfoUrl || "",
      publicDomain,
      requiresAttribution: !publicDomain,
      apiBibleUrl: starterPlan ? "https://api.bible" : "",
    });
  }
  return versions;
}
