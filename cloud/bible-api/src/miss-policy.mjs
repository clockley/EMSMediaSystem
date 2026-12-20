export const WINDOW_MS = 60_000;
const FIRST_MISSES = 3; // A cold catalog, book list and chapter.
const MORE_WORK_AT = 0.75;
const LIGHT_USE_ONLY_AT = 0.90;

function integer(value, min = 1) {
  const parsed = typeof value === "string" && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : null;
}

export function missPolicy(env) {
  const total = integer(env.UPSTREAM_MISSES_PER_MINUTE);
  const searches = integer(env.SEARCH_MISSES_PER_MINUTE);
  if (!total || !searches) return null;
  const perKey = integer(env.INSTALLATION_MISSES_PER_MINUTE ?? 24);
  const searchesPerKey = integer(env.INSTALLATION_SEARCHES_PER_MINUTE ?? 6);
  const reserve = {
    catalog: integer(env.CATALOG_RESERVE_PER_MINUTE ?? Math.floor(total / 10), 0),
    books: integer(env.BOOKS_RESERVE_PER_MINUTE ?? Math.floor(total / 10), 0),
    chapter: integer(env.CHAPTER_RESERVE_PER_MINUTE ?? Math.floor(total / 2), 0),
    search: 0,
  };
  if (!perKey || !searchesPerKey || Object.values(reserve).includes(null)) return null;
  const shared = total - reserve.catalog - reserve.books - reserve.chapter;
  if (shared < 1 || searches > shared) return null;
  return { total, searches, reserve, shared, perKey, searchesPerKey };
}

// Preserve live admissions across upgrades. Old records have no installation
// or route metadata. Charge them to shared capacity until they age out.
export function liveMisses(stored, now) {
  const cutoff = now - WINDOW_MS;
  if (!stored) return [];
  if (stored.entries) return stored.entries.filter(entry => entry.at > cutoff);
  let search = 0;
  return stored.all.map(at => {
    const isSearch = stored.searches[search] === at;
    if (isSearch) search++;
    return { at, kind: isSearch ? "search" : "legacy" };
  }).filter(entry => entry.at > cutoff);
}

// Only spend slots above a route's protected minimum from the common pool.
// Evaluate the next available time by expiring admissions in timestamp order,
// including any simultaneous per-key, shared and global constraints.
export function decideMiss(policy, entries, kind, installation, extraWork, now) {
  const { reserve, total, shared, searches, perKey, searchesPerKey } = policy;
  const counts = { catalog: 0, books: 0, chapter: 0, search: 0, legacy: 0 };
  let own = 0, ownSearches = 0;
  function count(entry, delta) {
    counts[entry.kind] += delta;
    if (entry.installation === installation) {
      own += delta;
      if (entry.kind === "search") ownSearches += delta;
    }
  }
  for (const entry of entries) count(entry, 1);
  const sharedUse = () => counts.legacy + counts.search +
    Math.max(0, counts.catalog - reserve.catalog) +
    Math.max(0, counts.books - reserve.books) +
    Math.max(0, counts.chapter - reserve.chapter);

  const usage = { total: entries.length, shared: sharedUse(), searches: counts.search };
  let reason, callerLimited = false;
  for (let expired = 0; expired <= entries.length;) {
    const active = entries.length - expired;
    const needsShared = counts[kind] >= reserve[kind];
    const pressure = Math.max(active / total, needsShared ? sharedUse() / shared : 0,
      kind === "search" ? counts.search / searches : 0);
    let blocked;
    if (active >= total) blocked = "global";
    else if (kind === "search" && counts.search >= searches) blocked = "search";
    else if (needsShared && sharedUse() >= shared) blocked = "reserved";
    else if (own >= perKey || (kind === "search" && ownSearches >= searchesPerKey)) blocked = "installation";
    else if (kind !== "catalog" && own >= FIRST_MISSES && pressure >= LIGHT_USE_ONLY_AT) blocked = "fairness";

    if (!blocked) {
      if (expired) {
        const retryAfter = Math.ceil((entries[expired - 1].at + WINDOW_MS - now) / 1000);
        const result = { status: "limited", reason, retryAfter };
        // The shared pool may reopen before this key is eligible. A waiter
        // must then get its own decision instead of inheriting that delay.
        if (callerLimited) result.callerLimited = true;
        return { result, usage };
      }
      if (!extraWork && kind !== "catalog" && own >= FIRST_MISSES && pressure >= MORE_WORK_AT) {
        return { result: { status: "challenge" }, usage };
      }
      usage.total++;
      if (needsShared) usage.shared++;
      if (kind === "search") usage.searches++;
      return { result: { status: "ok" }, usage };
    }
    if (blocked === "installation" || blocked === "fairness") callerLimited = true;
    reason ??= blocked;
    // Admissions in the same millisecond expire together.
    const at = entries[expired].at;
    do { count(entries[expired++], -1); } while (entries[expired]?.at === at);
  }
}
