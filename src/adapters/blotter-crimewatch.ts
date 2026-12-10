// CrimeWatch (crimewatch.net / *.crimewatchpa.com) blotter adapter. CrimeWatch
// is a platform many Pennsylvania police departments publish on.
//
// Since its rebuild (late October 2026) crimewatch.net serves each
// department's lists as server-rendered HTML; those pages are parsed directly
// (see "The rebuilt site" below). For a page that still carries the old Drupal
// settings, the adapter falls back to the original path described next.
//
// The old site was a Drupal 7 site whose incident blotter is client-side
// rendered, so it has no server-rendered <table> the generic blotter_html
// parser can see. This adapter instead calls the same JSON API the site's own
// frontend uses to render itself.
//
// Auth is a page-embedded, non-secret API key (shipped to every visitor's
// browser in Drupal.settings) plus a CSRF token from an unauthenticated GET —
// the same mechanism the public website itself uses for anonymous visitors,
// not a private/paid API. Confirmed live against a real department feed
// (2026-07-10): returns title, full teaser body, timestamps, and lat/lng —
// richer than anything the HTML/PDF adapters extract.
//
// Source metadata shape: { provider: "blotter_crimewatch", url: "https://crimewatch.net/us/pa/<county>/<dept>-pd/incidents" }
import type {
  Locality,
  CivicSource,
  MetaFor,
  AdapterContext,
  AdapterResult,
  CivicRecord,
  CivicLogger,
  HttpPolicy,
} from "../types.js";
import { robotsAllows } from "../internal.js";
import { httpFetch } from "../http.js";
import { observed } from "../telemetry.js";
import { saveRecords } from "../sink.js";
import { createRun } from "../outcome.js";
import { readText, readJson, MAX_HTML_BYTES, MAX_JSON_BYTES } from "../body.js";

const MAX_PAGES = 10;

export function isCrimewatchUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "crimewatch.net" || host.endsWith(".crimewatchpa.com");
  } catch {
    return false;
  }
}

interface CrimewatchSettings {
  gid: string;
  apiKey: string;
  apiBase: string; // e.g. "https://crimewatch.net/"
}

// Drupal 7 emits its client-side config as `jQuery.extend(Drupal.settings, {...});`
// — a single JSON object literal (valid JSON, not JS-with-functions). The page
// has other unrelated `something({...});`-shaped script blocks later on (e.g.
// a language-switcher widget), so a regex matching to the LAST `});` on the
// page over-grabs; a real brace-depth walk from the opening `{` is required
// to find the actual matching close.
function extractJsonObject(text: string, startBrace: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startBrace; i < text.length; i++) {
    const ch = text.charAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(startBrace, i + 1);
    }
  }
  return null;
}

// The page's own JSON says where the feed API lives, and the token GET and feed
// POST go there. A page we scraped must not be able to aim those at an arbitrary
// host, so accept only the CrimeWatch platform or the host we fetched the page from.
function apiHostAllowed(sitePath: string, pageUrl: string): boolean {
  try {
    const api = new URL(sitePath);
    if (api.protocol !== "http:" && api.protocol !== "https:") return false;
    return isCrimewatchUrl(sitePath) || api.hostname.toLowerCase() === new URL(pageUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
}

function extractSettings(html: string, pageUrl: string): CrimewatchSettings | null {
  const anchor = html.indexOf("jQuery.extend(Drupal.settings,");
  if (anchor === -1) return null;
  const braceStart = html.indexOf("{", anchor);
  if (braceStart === -1) return null;
  const json = extractJsonObject(html, braceStart);
  if (!json) return null;

  let parsed: {
    cw_web?: { api_key?: string; site_path?: string; base_path?: string; feed?: { data?: { gid?: string } } };
  };
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const cw = parsed.cw_web;
  const gid = cw?.feed?.data?.gid;
  const apiKey = cw?.api_key;
  const sitePath = cw?.site_path;
  const basePath = cw?.base_path;
  if (!gid || !apiKey || !sitePath || !basePath) return null;
  if (!apiHostAllowed(sitePath, pageUrl)) return null;
  return { gid, apiKey, apiBase: `${sitePath}${basePath}` };
}

export interface CrimewatchFetchOptions {
  fetch?: typeof fetch;
  userAgent?: string;
  skipRobotsCheck?: boolean;
  robotsCheck?: (url: string) => Promise<boolean>;
  http?: HttpPolicy;
  logger?: CivicLogger;
}

async function getToken(apiBase: string, opts: CrimewatchFetchOptions): Promise<string | null> {
  try {
    const res = await httpFetch(opts, `${apiBase}services/session/token`, {}, { timeoutMs: 10_000 });
    if (!res.ok) return null;
    return (await readText(res, 4096)).trim();
  } catch {
    return null;
  }
}

// Common entities seen in CrimeWatch text. No external dependency, matching
// the rest of the blotter-* adapters. `&amp;` goes last so "&amp;#039;" stays
// literal text instead of turning into an apostrophe.
function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n: string) => {
      const code = Number(n);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export interface CrimewatchIncident {
  nid: number;
  title: string;
  body: string;
  dateIso: string | null;
  lat: string | null;
  lng: string | null;
  groupTitle: string | null;
  /** The report's own page. Only the rebuilt site's HTML lists give it. */
  url?: string | null;
}

// ── The rebuilt site (crimewatch.net, live by late October 2026) ──────────
// Each department's incident, arrest, case and warrant lists are plain HTML,
// one card per report in `<li data-nid="…" data-type="…">`. The pages carry no
// Drupal settings, so the feed API below finds nothing for them. The nid is
// the same Drupal node id the old API returned, so the `crimewatch:<nid>` key
// is unchanged and nothing stored from the API is saved twice.
export const CRIMEWATCH_LISTS = ["incidents", "arrests", "cases", "warrants"] as const;

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, " "));
}

function isListingSite(html: string): boolean {
  return html.includes('data-block="NewsCard"') || /<meta name="cw:agency"/.test(html);
}

// A real card is a few KB; a page lists 10 to 25. The caps bound the per-card
// regexes below and the work one hostile page can cause.
const MAX_CARD_CHARS = 20_000;
const MAX_CARDS_PER_PAGE = 500;

// Each `<li …>` with its content up to the next `</li>`, found by indexOf in
// one forward pass. A regex with a lazy body rescanned to the end of the page
// for every unclosed `<li`, quadratic on a page of them (2 MB took ~5 s).
function* listItems(html: string): Generator<{ opener: string; card: string }> {
  let at = 0;
  for (;;) {
    const start = html.indexOf("<li", at);
    if (start === -1) return;
    const next = html.charAt(start + 3);
    // Decide it is a real <li> before searching for ">": a page of <link>,
    // <lix… with one ">" at the end would otherwise rescan to the end each time.
    if (next !== " " && next !== ">" && next !== "\t" && next !== "\n" && next !== "\r") {
      at = start + 3;
      continue;
    }
    const openEnd = html.indexOf(">", start + 3);
    if (openEnd === -1) return;
    const close = html.indexOf("</li>", openEnd);
    if (close === -1) return; // nothing after this can close: stop instead of rescanning
    yield { opener: html.slice(start, openEnd + 1), card: html.slice(openEnd + 1, close) };
    at = close + 5;
  }
}

/** Parse one rebuilt-site list page. `pageUrl` resolves the cards' relative links. */
export function parseCrimewatchListing(html: string, pageUrl: string): CrimewatchIncident[] {
  const agencyMatch = html.match(/<meta name="cw:agency" content="([^"]*)"/);
  const agency = decodeEntities(agencyMatch?.[1] ?? "") || null;
  const out: CrimewatchIncident[] = [];
  for (const { opener, card } of listItems(html)) {
    if (out.length >= MAX_CARDS_PER_PAGE) break;
    const nid = Number(opener.match(/\bdata-nid="(\d{1,12})"/)?.[1] ?? 0);
    if (!nid || card.length > MAX_CARD_CHARS || !card.includes('data-block="NewsCard"')) continue;
    const link = card.match(/<h2\b[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link) continue;
    const title = stripTags(link[2] ?? "");
    if (!title) continue;
    const date = card.match(/<time\b[^>]*datetime="(\d{4}-\d{2}-\d{2})/);
    const body = card.match(/<p\b[^>]*>([\s\S]*?)<\/p>/);
    let url: string | null = null;
    try {
      const resolved = new URL(decodeEntities(link[1] ?? ""), pageUrl);
      url = resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.toString() : null;
    } catch {
      url = null;
    }
    out.push({
      nid,
      title,
      body: body ? stripTags(body[1] ?? "") : "",
      dateIso: date?.[1] ?? null,
      lat: null,
      lng: null,
      groupTitle: agency,
      url,
    });
  }
  return out;
}

/** The department's root on crimewatch.net, from any of its list URLs. */
export function crimewatchAgencyBase(listUrl: string): string {
  const u = new URL(listUrl);
  u.search = "";
  u.hash = "";
  u.pathname = u.pathname.replace(/\/+$/, "").replace(/\/(incidents|arrests|cases|warrants|most-wanted)$/, "");
  return u.toString().replace(/\/+$/, "");
}

interface FeedResponse {
  results: Array<{
    nid: number;
    title: string;
    body: string;
    date?: { created?: number };
    lat?: string;
    lng?: string;
    group?: { title?: string };
  }>;
  page: number;
  pages: number;
  count: number;
}

// Departments spread police-activity content across multiple CrimeWatch
// "bundles" rather than putting everything under one — confirmed live
// 2026-07-10: one department's "incident" bundle was stale (last post 82 days
// before this was tested) while its "arrest" and "case" bundles had content
// from the same week. Stopping at the first non-empty bundle (an earlier
// version of this adapter did exactly that) silently misses genuinely recent
// activity a department posted under a different category. Fetch and merge
// all four instead — the sink's dedupe on dedupeKey makes re-runs across
// overlapping bundles a no-op.
const BUNDLES = ["incident", "arrest", "case", "warrant"] as const;

async function fetchFeedPage(
  settings: CrimewatchSettings,
  token: string,
  bundle: string,
  page: number,
  opts: CrimewatchFetchOptions
): Promise<FeedResponse | null> {
  try {
    const res = await httpFetch(
      opts,
      `${settings.apiBase}api/cw_web/feed?api-key=${encodeURIComponent(settings.apiKey)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": token,
        },
        body: JSON.stringify({
          gid: settings.gid,
          page,
          pageSize: 10,
          bundle,
          teaserLength: 280, // server-enforced max; 406s above this
          sticky: 1,
          cache: 1,
        }),
      },
      { timeoutMs: 15_000, idempotent: true } // a read-only feed query, safe to repeat
    );
    if (!res.ok) return null;
    const body = (await readJson(res, MAX_JSON_BYTES)) as FeedResponse | null;
    // An error payload served as 200 has no results array: treat it as no answer.
    return body && typeof body === "object" && Array.isArray(body.results) ? body : null;
  } catch {
    return null;
  }
}

// Fetches the department's blotter page once to recover its gid/api key
// (self-healing if CrimeWatch ever rotates the key — no secrets persisted in
// source metadata), then paginates the real feed API. `maxPages=1` is enough
// to validate a candidate URL without pulling full history.
export async function fetchCrimewatchIncidents(
  url: string,
  options: CrimewatchFetchOptions = {},
  maxPages = MAX_PAGES
): Promise<CrimewatchIncident[]> {
  return (await fetchCrimewatch(url, options, maxPages)).incidents;
}

interface CrimewatchFetch {
  incidents: CrimewatchIncident[];
  /** Why the fetch came back empty or short; empty when it ran clean. */
  problems: string[];
  /** True when robots.txt refused the page (a policy skip, not a failure). */
  robotsBlocked: boolean;
}

async function fetchCrimewatch(
  url: string,
  options: CrimewatchFetchOptions,
  maxPages: number
): Promise<CrimewatchFetch> {
  const problems: string[] = [];
  const incidents: CrimewatchIncident[] = [];
  const stop = (problem: string): CrimewatchFetch => ({
    incidents,
    problems: [...problems, problem],
    robotsBlocked: false,
  });
  if (!(await robotsAllows(url, options))) return { incidents, problems, robotsBlocked: true };

  let html: string;
  let finalUrl = url;
  try {
    const res = await httpFetch(options, url, {}, { timeoutMs: 10_000 });
    if (!res.ok) return stop(`HTTP ${res.status} from ${url}`);
    // The old *.crimewatchpa.com addresses redirect to crimewatch.net; the
    // lists are read relative to where the page actually is.
    if (res.url) finalUrl = res.url;
    html = await readText(res, MAX_HTML_BYTES);
  } catch (err) {
    return stop(`fetch error for ${url} — ${err}`);
  }

  if (isListingSite(html)) return readListings(html, finalUrl, options, maxPages);

  const settings = extractSettings(html, url);
  if (!settings) return stop(`could not read CrimeWatch settings from ${url}`);

  const token = await getToken(settings.apiBase, options);
  if (!token) return stop("could not get a CrimeWatch session token");

  const pushResults = (data: FeedResponse) => {
    for (const r of data.results ?? []) {
      incidents.push({
        nid: r.nid,
        title: r.title,
        body: decodeEntities(r.body ?? ""),
        dateIso: r.date?.created ? new Date(r.date.created * 1000).toISOString().slice(0, 10) : null,
        lat: r.lat ?? null,
        lng: r.lng ?? null,
        groupTitle: r.group?.title ?? null,
      });
    }
  };

  for (const bundle of BUNDLES) {
    const first = await fetchFeedPage(settings, token, bundle, 0, options);
    if (!first) {
      problems.push(`"${bundle}" feed did not answer with usable data`);
      continue;
    }
    if (first.count === 0) continue;

    pushResults(first);
    const totalPages = first.pages ?? 1;
    let page = 1;
    while (page < totalPages && page < maxPages) {
      await new Promise((r) => setTimeout(r, 300));
      const data = await fetchFeedPage(settings, token, bundle, page, options);
      if (!data) {
        problems.push(`"${bundle}" feed stopped answering at page ${page + 1} of ${totalPages}`);
        break;
      }
      pushResults(data);
      page++;
    }
    if (page < totalPages && page >= maxPages && maxPages > 1) {
      problems.push(`"${bundle}" feed has ${totalPages} pages; only the first ${maxPages} were read`);
    }
  }

  return { incidents, problems, robotsBlocked: false };
}

// One rebuilt-site list page. null with no problem for a list the department
// does not have (404) or robots.txt refuses; null with a problem otherwise.
async function getListPage(
  url: string,
  options: CrimewatchFetchOptions,
  problems: string[]
): Promise<string | null> {
  if (!(await robotsAllows(url, options))) return null;
  try {
    const res = await httpFetch(options, url, {}, { timeoutMs: 15_000 });
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      problems.push(`HTTP ${res.status} from ${url}`);
      return null;
    }
    return await readText(res, MAX_HTML_BYTES);
  } catch (err) {
    problems.push(`fetch error for ${url} — ${err}`);
    return null;
  }
}

// Reads the department's four lists, up to `maxPages` pages each, dropping
// reports listed twice (a report can show in more than one list).
async function readListings(
  firstHtml: string,
  firstUrl: string,
  options: CrimewatchFetchOptions,
  maxPages: number
): Promise<CrimewatchFetch> {
  const problems: string[] = [];
  const incidents: CrimewatchIncident[] = [];
  const seen = new Set<number>();
  const add = (items: CrimewatchIncident[]) => {
    for (const it of items) {
      if (seen.has(it.nid)) continue;
      seen.add(it.nid);
      incidents.push(it);
    }
  };
  let base: string;
  try {
    base = crimewatchAgencyBase(firstUrl);
  } catch {
    return { incidents, problems: [`could not read a CrimeWatch department address from ${firstUrl}`], robotsBlocked: false };
  }
  const firstList = firstUrl.split(/[?#]/)[0]?.replace(/\/+$/, "");

  for (const list of CRIMEWATCH_LISTS) {
    const listUrl = `${base}/${list}`;
    let html = firstList === listUrl ? firstHtml : await getListPage(listUrl, options, problems);
    if (html === null) continue;
    add(parseCrimewatchListing(html, listUrl));
    let page = 1;
    for (; page < maxPages; page++) {
      if (!html.includes(`?page=${page}"`)) break;
      const next = await getListPage(`${listUrl}?page=${page}`, options, problems);
      if (next === null) break;
      const items = parseCrimewatchListing(next, listUrl);
      if (!items.length) break;
      add(items);
      html = next;
    }
    if (page >= maxPages && maxPages > 1 && html.includes(`?page=${page}"`)) {
      problems.push(`"${list}" list has more pages; only the first ${maxPages} were read`);
    }
  }
  return { incidents, problems, robotsBlocked: false };
}

export function ingestCrimewatchBlotter(
  locality: Locality,
  source: CivicSource,
  meta: MetaFor<"blotter_crimewatch">,
  ctx: AdapterContext
): Promise<AdapterResult> {
  return observed(ctx, { provider: "blotter_crimewatch", locality, source }, () => runCrimewatchBlotter(locality, source, meta, ctx));
}

async function runCrimewatchBlotter(
  locality: Locality,
  source: CivicSource,
  meta: MetaFor<"blotter_crimewatch">,
  ctx: AdapterContext
): Promise<AdapterResult> {
  const run = createRun(ctx, `[${locality.name}] blotter_crimewatch:`);
  const url = meta.url ?? source.url;
  if (!url) return run.fail("no url in source metadata");

  const fetched = await fetchCrimewatch(url, ctx, MAX_PAGES);
  if (fetched.robotsBlocked) return run.skip("disallowed by robots.txt — skipping");
  const { incidents } = fetched;
  for (const p of fetched.problems) await run.problem(p);
  if (!incidents.length) {
    // Nothing came back: a clean feed with no posts is "ok", a feed that
    // errored is already recorded as a problem and so reports "failed".
    return run.done({ inserted: 0, skipped: 0 }, 0);
  }

  const records: CivicRecord[] = [];

  for (const inc of incidents) {
    const details: Record<string, unknown> = { nid: inc.nid };
    if (inc.lat && inc.lng) {
      details.lat = inc.lat;
      details.lng = inc.lng;
    }
    if (inc.groupTitle) details.group = inc.groupTitle;

    records.push({
      provider: "blotter_crimewatch",
      type: "police_blotter",
      title: inc.title,
      summary: inc.body || null,
      date: inc.dateIso,
      url: inc.url ?? null,
      // Drupal node id is unique across the CrimeWatch platform.
      dedupeKey: `crimewatch:${inc.nid}`,
      localityName: locality.name,
      sourceId: source.id,
      raw: details,
    });
  }

  const result = await saveRecords(ctx, run, records);
  await ctx.logger?.log(
    `[${locality.name}] blotter_crimewatch: +${result.inserted} records, ${result.skipped} skipped from ${url}`
  );
  return run.done(result, records.length);
}
