import { describe, it, expect, vi } from "vitest";
import {
  ingestCrimewatchBlotter,
  fetchCrimewatchIncidents,
  isCrimewatchUrl,
  parseCrimewatchListing,
  crimewatchAgencyBase,
} from "./blotter-crimewatch.js";
import { MemorySink } from "../types.js";
import type { AdapterContext } from "../types.js";

// SYNTHETIC page + API shapes reconstructed from the adapter's documented
// contract (Drupal.settings embed, session token, POST feed). Not captured
// from a live CrimeWatch site; they guard the parsing logic, not CrimeWatch's
// current markup.
const SETTINGS = {
  cw_web: {
    api_key: "pub-key",
    site_path: "https://crimewatch.net",
    base_path: "/",
    feed: { data: { gid: "42" } },
  },
};
// A later unrelated script block with a '});' must not confuse extraction,
// and braces inside strings must not unbalance the walk.
const PAGE = (settings: unknown) => `<html><script>
jQuery.extend(Drupal.settings, ${JSON.stringify({ ...(settings as object), note: "has } and { braces" })});
</script><script>widget({"lang":"en"});</script></html>`;

function feed(bundleResults: Record<string, unknown[]>, pages = 1) {
  return (bundle: string, page: number) => ({
    results: page === 0 || pages > 1 ? bundleResults[bundle] ?? [] : [],
    page,
    pages,
    count: (bundleResults[bundle] ?? []).length,
  });
}

function makeFetch(opts: { html?: string; token?: string | null; feedFn?: (b: string, p: number) => unknown }) {
  return vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("services/session/token")) {
      return opts.token === null ? new Response("", { status: 403 }) : new Response(opts.token ?? "csrf-tok\n");
    }
    if (url.includes("api/cw_web/feed")) {
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify(opts.feedFn?.(body.bundle, body.page)));
    }
    return new Response(opts.html ?? PAGE(SETTINGS));
  });
}

const URL1 = "https://crimewatch.net/us/pa/county/town-pd/incidents";
const baseOpts = { skipRobotsCheck: true };

describe("isCrimewatchUrl", () => {
  it("matches crimewatch.net and *.crimewatchpa.com only", () => {
    expect(isCrimewatchUrl("https://crimewatch.net/us/pa/x")).toBe(true);
    expect(isCrimewatchUrl("https://town.crimewatchpa.com/x")).toBe(true);
    expect(isCrimewatchUrl("https://evilcrimewatch.net/x")).toBe(false);
    expect(isCrimewatchUrl("not a url")).toBe(false);
  });
});

describe("fetchCrimewatchIncidents", () => {
  it("returns [] when settings can't be found, the token fails, or the page errors", async () => {
    expect(await fetchCrimewatchIncidents(URL1, { ...baseOpts, fetch: makeFetch({ html: "<html>nothing</html>" }) as unknown as typeof fetch })).toEqual([]);
    expect(await fetchCrimewatchIncidents(URL1, { ...baseOpts, fetch: makeFetch({ token: null }) as unknown as typeof fetch })).toEqual([]);
    const missingGid = PAGE({ cw_web: { ...SETTINGS.cw_web, feed: {} } });
    expect(await fetchCrimewatchIncidents(URL1, { ...baseOpts, fetch: makeFetch({ html: missingGid }) as unknown as typeof fetch })).toEqual([]);
  });

  it("merges all four bundles, decodes entities, and converts timestamps", async () => {
    const created = Date.UTC(2026, 2, 4) / 1000;
    const f = makeFetch({
      feedFn: feed({
        incident: [{ nid: 1, title: "Theft", body: "Tom &amp; Jerry&nbsp;took  it", date: { created }, lat: "40.1", lng: "-79.9", group: { title: "Patrol" } }],
        arrest: [{ nid: 2, title: "Arrest", body: "" }],
        case: [],
        warrant: [{ nid: 3, title: "Warrant", body: "x" }],
      }),
    });
    const inc = await fetchCrimewatchIncidents(URL1, { ...baseOpts, fetch: f as unknown as typeof fetch });
    expect(inc.map((i) => i.nid)).toEqual([1, 2, 3]);
    expect(inc[0]).toMatchObject({ body: "Tom & Jerry took it", dateIso: "2026-03-04", lat: "40.1", groupTitle: "Patrol" });
    expect(inc[1]).toMatchObject({ dateIso: null, lat: null, groupTitle: null });
    // sends the token and key the page provided
    const feedCall = f.mock.calls.find((c) => String(c[0]).includes("api/cw_web/feed"));
    expect(String(feedCall?.[0])).toContain("api-key=pub-key");
    expect((feedCall?.[1]?.headers as Record<string, string>)["X-CSRF-Token"]).toBe("csrf-tok");
  });

  it("honors robots.txt", async () => {
    const f = vi.fn(async (u: unknown) =>
      String(u).endsWith("/robots.txt") ? new Response("User-agent: *\nDisallow: /") : new Response(PAGE(SETTINGS))
    );
    expect(await fetchCrimewatchIncidents("https://crimewatch.net/blocked-by-robots", { fetch: f as unknown as typeof fetch })).toEqual([]);
  });
});

describe("ingestCrimewatchBlotter", () => {
  const locality = { name: "Townsville" };

  it("ingests with nid-based dedupe and keeps lat/lng in raw", async () => {
    const sink = new MemorySink();
    const ctx: AdapterContext = {
      sink,
      skipRobotsCheck: true,
      fetch: makeFetch({ feedFn: feed({ incident: [{ nid: 99, title: "Burglary", body: "b", lat: "1", lng: "2" }] }) }) as unknown as typeof fetch,
    };
    const meta = { provider: "blotter_crimewatch", url: URL1 } as const;
    expect(await ingestCrimewatchBlotter(locality, { id: 1 }, meta, ctx)).toMatchObject({ inserted: 1, skipped: 0 });
    expect(sink.records.get("crimewatch:99")).toMatchObject({ type: "police_blotter", title: "Burglary", raw: { nid: 99, lat: "1", lng: "2" } });
    expect(await ingestCrimewatchBlotter(locality, { id: 1 }, meta, ctx)).toMatchObject({ inserted: 0, skipped: 1 });
  });

  it("reports a missing url as failed, and genuinely empty feeds as ok", async () => {
    const log = vi.fn();
    const ctx: AdapterContext = { sink: new MemorySink(), logger: { log }, skipRobotsCheck: true, fetch: makeFetch({ feedFn: feed({}) }) as unknown as typeof fetch };
    const noUrl = await ingestCrimewatchBlotter(locality, { id: 1 }, { provider: "blotter_crimewatch" }, ctx);
    expect(noUrl).toMatchObject({ status: "failed", problems: ["no url in source metadata"] });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no url"), "warn");
    const empty = await ingestCrimewatchBlotter(locality, { id: 1 }, { provider: "blotter_crimewatch", url: URL1 }, ctx);
    expect(empty).toMatchObject({ inserted: 0, skipped: 0, status: "ok", problems: [] });
  });
});


// SYNTHETIC pages in the shape crimewatch.net served on 2026-12-09 after the
// rebuild (server-rendered NewsCards inside <li data-nid data-type>). Titles
// and text are made up.
const NEW_BASE = "https://crimewatch.net/us/pa/county/town-pd";
function card(nid: number, type: string, date: string, title: string, body: string, slug: string) {
  return `<li data-nid="${nid}" data-type="${type}" class="x"><article data-block="NewsCard" class="relative"><div class="tile"><div data-block="TypeTile" aria-hidden="true"><span>TOWN PD</span><span>${type.toUpperCase()}</span></div></div><div class="p-4"><div><span><span data-icon="siren"></span>${type}</span><time datetime="${date}">Dec 1, 2026</time></div><h2 class="t"><a href="/us/pa/county/town-pd/123/${type}s/${slug}" class="l">${title}</a></h2><p class="b">${body}</p><span>Read more</span></div></article></li>`;
}
function listPage(cards: string[], list = "cases", nextPage?: number) {
  return `<html><head><meta name="cw:agency" content="Town Police Department"><meta name="cw-matomo" data-gid="123" data-nid="0"></head><body><ul>${cards.join("")}</ul>${
    nextPage ? `<a href="/us/pa/county/town-pd/${list}?page=${nextPage}">Next</a>` : ""
  }</body></html>`;
}
// Serves pages by exact URL (404 otherwise); `redirects` answers 301 with a Location.
function serve(pages: Record<string, string>, redirects: Record<string, string> = {}) {
  return vi.fn(async (input: unknown) => {
    const url = String(input);
    if (redirects[url]) return new Response("", { status: 301, headers: { location: redirects[url] } });
    const res = new Response(pages[url] ?? "not found", { status: pages[url] !== undefined ? 200 : 404 });
    Object.defineProperty(res, "url", { value: url });
    return res;
  });
}

describe("parseCrimewatchListing", () => {
  it("reads nid, title, date, teaser, agency and an absolute link from each card", () => {
    const html = listPage([
      card(391803, "case", "2026-11-01", "Stabbing &amp; Investigation", "Officers were dispatched to the 100 block of Main St&#039;s alley...", "stabbing"),
      card(391810, "case", "2026-11-01", "MVA", "A two-vehicle crash.", "mva"),
    ]);
    expect(parseCrimewatchListing(html, `${NEW_BASE}/cases`)).toEqual([
      {
        nid: 391803,
        title: "Stabbing & Investigation",
        body: "Officers were dispatched to the 100 block of Main St's alley...",
        dateIso: "2026-11-01",
        lat: null,
        lng: null,
        groupTitle: "Town Police Department",
        url: `${NEW_BASE}/123/cases/stabbing`,
      },
      expect.objectContaining({ nid: 391810, title: "MVA", dateIso: "2026-11-01" }),
    ]);
  });

  it("ignores list items that are not cards, the old Drupal page and an empty list", () => {
    const html = listPage([`<li data-nid="5"><a href="/x">menu</a></li>`, card(7, "arrest", "2026-10-02", "DUI Arrest", "x", "dui")]);
    expect(parseCrimewatchListing(html, `${NEW_BASE}/arrests`).map((i) => i.nid)).toEqual([7]);
    expect(parseCrimewatchListing(PAGE(SETTINGS), NEW_BASE)).toEqual([]);
    expect(parseCrimewatchListing(listPage([]), `${NEW_BASE}/warrants`)).toEqual([]);
  });

  it("stays linear on hostile markup: unclosed cards, huge cards, too many cards", () => {
    const unclosed = `<li data-nid="1"><article data-block="NewsCard">`.repeat(40_000); // ~2 MB, no </li>
    const started = performance.now();
    expect(parseCrimewatchListing(unclosed, NEW_BASE)).toEqual([]);
    // Tags that only start like <li (<link>, <lix…) with one ">" at the very end.
    expect(parseCrimewatchListing("<lix".repeat(500_000) + ">", NEW_BASE)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);

    const huge = `<li data-nid="2"><article data-block="NewsCard"><h2><a href="/a">Big</a></h2>${"x".repeat(100_000)}</article></li>`;
    expect(parseCrimewatchListing(huge + card(3, "case", "2026-11-01", "Small", "s", "s"), NEW_BASE).map((i) => i.nid)).toEqual([3]);

    const many = Array.from({ length: 600 }, (_, i) => card(i + 1, "case", "2026-11-01", `T${i}`, "b", `s${i}`)).join("");
    expect(parseCrimewatchListing(many, NEW_BASE)).toHaveLength(500);
  });

  it("keeps a card with no date or teaser", () => {
    const html = `<ul><li data-nid="9" data-type="incident"><article data-block="NewsCard"><h2><a href="/a">Theft</a></h2></article></li></ul>`;
    expect(parseCrimewatchListing(html, NEW_BASE)[0]).toMatchObject({ nid: 9, title: "Theft", body: "", dateIso: null, groupTitle: null });
  });
});

describe("crimewatchAgencyBase", () => {
  it("strips a trailing list name, query and slash", () => {
    expect(crimewatchAgencyBase(`${NEW_BASE}/incidents`)).toBe(NEW_BASE);
    expect(crimewatchAgencyBase(`${NEW_BASE}/cases?page=2`)).toBe(NEW_BASE);
    expect(crimewatchAgencyBase(`${NEW_BASE}/`)).toBe(NEW_BASE);
  });
});

describe("fetchCrimewatchIncidents on the rebuilt site", () => {
  const OLD = "https://columbia.crimewatchpa.com/townpd/incidents";
  const site = {
    [`${NEW_BASE}/incidents`]: listPage([card(1, "incident", "2026-12-01", "A", "a", "a")], "incidents"),
    [`${NEW_BASE}/arrests`]: listPage([card(2, "arrest", "2026-11-30", "B", "b", "b")], "arrests"),
    [`${NEW_BASE}/cases`]: listPage([card(3, "case", "2026-11-29", "C", "c", "c")], "cases", 1),
    [`${NEW_BASE}/cases?page=1`]: listPage([card(4, "case", "2026-11-01", "D", "d", "d"), card(1, "incident", "2026-12-01", "A", "a", "a")]),
    [`${NEW_BASE}/warrants`]: listPage([], "warrants"),
  };

  it("follows the old-domain redirect, reads all four lists, pages through and drops repeats", async () => {
    const f = serve(site, { [OLD]: `${NEW_BASE}/incidents` });
    const inc = await fetchCrimewatchIncidents(OLD, { ...baseOpts, fetch: f as unknown as typeof fetch });
    expect(inc.map((i) => i.nid)).toEqual([1, 2, 3, 4]);
    expect(inc[0]).toMatchObject({ url: `${NEW_BASE}/123/incidents/a`, groupTitle: "Town Police Department" });
    // The incidents list was already read on the first fetch; the old feed API is never called.
    const urls = f.mock.calls.map(([u]) => String(u));
    expect(urls.filter((u) => u === `${NEW_BASE}/incidents`)).toHaveLength(1);
    expect(urls.some((u) => u.includes("api/cw_web/feed") || u.includes("session/token"))).toBe(false);
  });

  it("stops at maxPages", async () => {
    const f = serve(site);
    const inc = await fetchCrimewatchIncidents(`${NEW_BASE}/cases`, { ...baseOpts, fetch: f as unknown as typeof fetch }, 1);
    expect(inc.map((i) => i.nid)).toEqual([1, 2, 3]);
  });

  it("treats a missing list (404) as empty, not a failure", async () => {
    const { [`${NEW_BASE}/warrants`]: _gone, ...rest } = site;
    const ctx: AdapterContext = { sink: new MemorySink(), skipRobotsCheck: true, fetch: serve(rest) as unknown as typeof fetch };
    const result = await ingestCrimewatchBlotter({ name: "Town, PA" }, { id: 1 }, { provider: "blotter_crimewatch", url: `${NEW_BASE}/incidents` }, ctx);
    expect(result).toMatchObject({ inserted: 4, status: "ok", problems: [] });
  });

  it("reports a list that errors", async () => {
    const pages: Record<string, string> = { ...site };
    delete pages[`${NEW_BASE}/arrests`];
    const base = serve(pages);
    const f = vi.fn(async (input: unknown) =>
      String(input) === `${NEW_BASE}/arrests` ? new Response("", { status: 500 }) : base(input)
    );
    const ctx: AdapterContext = { sink: new MemorySink(), skipRobotsCheck: true, fetch: f as unknown as typeof fetch, http: { retries: 0 } };
    const result = await ingestCrimewatchBlotter({ name: "Town, PA" }, { id: 1 }, { provider: "blotter_crimewatch", url: `${NEW_BASE}/incidents` }, ctx);
    expect(result.status).toBe("partial");
    expect(result.problems.join(" ")).toContain(`HTTP 500 from ${NEW_BASE}/arrests`);
  });

  it("reports a list cut at the page cap", async () => {
    const long: Record<string, string> = { [`${NEW_BASE}/cases`]: listPage([card(1000, "case", "2026-11-01", "P0", "p", "p0")], "cases", 1) };
    for (let p = 1; p <= 11; p++) {
      long[`${NEW_BASE}/cases?page=${p}`] = listPage([card(1000 + p, "case", "2026-11-01", `P${p}`, "p", `p${p}`)], "cases", p + 1);
    }
    const ctx: AdapterContext = { sink: new MemorySink(), skipRobotsCheck: true, fetch: serve(long) as unknown as typeof fetch };
    const result = await ingestCrimewatchBlotter({ name: "Town, PA" }, { id: 1 }, { provider: "blotter_crimewatch", url: `${NEW_BASE}/cases` }, ctx);
    expect(result.inserted).toBe(10);
    expect(result.status).toBe("partial");
    expect(result.problems).toContain('"cases" list has more pages; only the first 10 were read');
  });

  it("saves each report's own page as the record url, keyed by nid as before", async () => {
    const sink = new MemorySink();
    const ctx: AdapterContext = { sink, skipRobotsCheck: true, fetch: serve(site) as unknown as typeof fetch };
    await ingestCrimewatchBlotter({ name: "Town, PA" }, { id: 1 }, { provider: "blotter_crimewatch", url: `${NEW_BASE}/incidents` }, ctx);
    expect(sink.records.get("crimewatch:3")).toMatchObject({
      url: `${NEW_BASE}/123/cases/c`,
      date: "2026-11-29",
      raw: { nid: 3, group: "Town Police Department" },
    });
  });
});
