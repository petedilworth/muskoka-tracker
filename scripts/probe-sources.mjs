// Discovery probe for prospective data sources.
//
//   node scripts/probe-sources.mjs          (or the "Probe data sources" Action)
//
// This writes nothing and touches no production path. It exists because the
// development sandbox's egress proxy blocks every third-party host, so the
// shape of these APIs cannot be observed while writing code against them. A
// parser written against a guessed response is code that looks finished and has
// never run — so this reports what is actually served, and the integration gets
// designed afterwards.
//
// Checks robots.txt before fetching anything else from a host, and reports
// rather than assumes.

const TIMEOUT_MS = 20000;

const ok = (s) => `\x1b[32m${s}\x1b[0m`;
const bad = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

async function get(url, opts = {}) {
  const started = Date.now();
  try {
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(opts.timeout ?? TIMEOUT_MS),
      headers: {
        // Identify honestly rather than impersonating a browser.
        'User-Agent': 'muskoka-tracker-probe/1.0 (+https://github.com/petedilworth/muskoka-tracker)',
        ...(opts.headers || {}),
      },
    });
    const text = await resp.text();
    return { ok: resp.ok, status: resp.status, url: resp.url, text, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, status: 0, error: e.message, ms: Date.now() - started };
  }
}

function head(title) {
  console.log(`\n${'─'.repeat(70)}\n${title}\n${'─'.repeat(70)}`);
}

// Report what robots.txt says about a path without pretending to be a full
// parser — the point is to surface the rules for a human to read.
async function robots(origin, paths) {
  const wanted = Array.isArray(paths) ? paths : [paths];
  const r = await get(`${origin}/robots.txt`);
  if (!r.ok) {
    console.log(`  robots.txt: ${bad(`HTTP ${r.status || r.error}`)} — treat as unknown, do not crawl`);
    return;
  }
  const lines = r.text.split('\n').map(l => l.trim()).filter(Boolean);
  const disallows = lines.filter(l => /^disallow:/i.test(l));
  console.log(`  robots.txt: ${ok('found')}, ${lines.length} lines, ${disallows.length} Disallow rules`);
  // Print the rules themselves. A count tells a reader nothing, and checking
  // only the one path we happened to think of is how /search/ went unexamined
  // while /download/ was cleared.
  for (const d of disallows) console.log(dim(`    ${d}`));
  for (const path of wanted) {
    const relevant = disallows.filter(l => {
      const rule = l.split(':')[1]?.trim();
      return rule && (rule === '/' || path.startsWith(rule));
    });
    console.log(relevant.length
      ? `  ${bad('DISALLOWED')} for ${path}: ${relevant.join(' | ')}`
      : `  ${ok('no rule blocks')} ${path}`);
  }
  const crawlDelay = lines.find(l => /^crawl-delay:/i.test(l));
  if (crawlDelay) console.log(`  ${crawlDelay}`);
}

// ── OPG: river stations on the Muskoka system ──
//
// South Falls, Hanna Chute and Trethewey Falls sit on the South Branch a few
// kilometres above Bracebridge, so their outflow would be the closest flow
// reading to the lake's main inflow. The page addresses for those three are
// taken from search results, not from a page we have opened: a 404 means the
// address is wrong, a 403 means OPG refuses automated readers.
const OPG_SITES = [
  ['Bala reach', '/sites/bala-reach/'],
  ['South Falls', '/sites/south-falls-generating-station/'],
  ['Hanna Chute', '/sites/hanna-chute-generating-station/'],
  ['Trethewey Falls', '/sites/trethewey-falls-generating-station/'],
];

async function probeOpg() {
  head('OPG — water.opg.com (river stations: Bala reach and the South Branch)');
  const origin = 'https://water.opg.com';
  await robots(origin, OPG_SITES.map(([, path]) => path));

  // The index page lists every site, which settles any wrong address above.
  const index = await get(`${origin}/`);
  console.log(`  site index: ${index.ok ? ok('HTTP 200') : bad(`HTTP ${index.status || index.error}`)}`);
  if (index.ok) {
    const links = [...new Set((index.text.match(/\/sites\/[a-z0-9-]+\/?/gi) || []))];
    const near = links.filter(l => /falls|chute|bala|muskoka|bracebridge/i.test(l));
    console.log(`  site links found: ${links.length}; Muskoka-looking: ${near.join(', ') || dim('none')}`);
  }

  for (const [name, path] of OPG_SITES) {
    console.log(`\n  ${name} — ${path}`);
    await probeOpgSite(origin, path);
  }
  console.log(dim('\n  → a 403 on every line means OPG blocks automated readers. Do not work'));
  console.log(dim('    around that; ask OPG for the data or leave this source out.'));
}

async function probeOpgSite(origin, path) {
  const page = await get(`${origin}${path}`);
  if (!page.ok) {
    console.log(`  page: ${bad(`HTTP ${page.status || page.error}`)}`);
    return;
  }
  console.log(`  page: ${ok('HTTP 200')}, ${(page.text.length / 1024).toFixed(0)} KB in ${page.ms}ms`);

  // Server-rendered numbers, or a JS shell that fetches them separately?
  const hasTable = /<table/i.test(page.text);
  const numbers = (page.text.match(/\d+\.\d{1,3}\s*(m³\/s|cms|m\b)/gi) || []).slice(0, 6);
  console.log(`  server-rendered table: ${hasTable ? ok('yes') : dim('no')}`);
  console.log(`  numeric readings visible in HTML: ${numbers.length ? ok(numbers.join(', ')) : dim('none')}`);
  const words = ['outflow', 'discharge', 'elevation', 'last 7 days'].filter(w => page.text.toLowerCase().includes(w));
  console.log(`  words present: ${words.join(', ') || dim('none')}`);
  if (hasTable) {
    const rows = (page.text.match(/<tr[\s\S]*?<\/tr>/gi) || []).slice(0, 4)
      .map(r => r.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    for (const r of rows) console.log(dim(`    row: ${r.slice(0, 140)}`));
  }

  // Candidate data endpoints referenced by the page or its scripts
  const urls = [...new Set(
    (page.text.match(/["'`]([^"'`]*\/(?:api|data|json|feed|graph)[^"'`]*)["'`]/gi) || [])
      .map(m => m.slice(1, -1)).filter(u => u.length < 200)
  )].slice(0, 15);
  console.log(`  candidate data endpoints (${urls.length}):`);
  for (const u of urls) console.log(`    ${u}`);

  const embedded = page.text.match(/(?:window\.\w+|var \w+)\s*=\s*(\{.{0,120}|\[.{0,120})/g) || [];
  console.log(`  embedded JS data blobs: ${embedded.length ? ok(String(embedded.length)) : dim('none')}`);
  if (embedded.length) console.log(`    e.g. ${embedded[0].replace(/\s+/g, ' ').slice(0, 110)}…`);
}

// ── DataStream: Muskoka water quality ──
//
// Queries below follow datastreamapp/api-docs (docs/README.md) rather than
// guesswork. Three things there matter and are easy to get wrong:
//
//   1. contains() is NOT supported. It appears in the docs only inside an HTML
//      comment. The operators are in, eq, lt, gt, lte, gte, ne — so a location
//      cannot be found by name substring, and the documented way to select an
//      area is a lat/long bounding box.
//   2. The location name field is `Name`, not `LocationName`.
//   3. Attribution is mandatory: any published use needs the citation, licence
//      and a link to https://doi.org/{DOI}, all of which come from /Metadata.
//      So /Metadata is probed first, not as an afterthought.

// Muskoka lakes, centred on the Bala coordinates already used for the satellite
// temperature lookup (45.01 N, -79.6 W). Wide enough to take in Lake Muskoka,
// Lake Rosseau and Lake Joseph.
const MUSKOKA_BOX = {
  latMin: '44.85', latMax: '45.40',
  lonMin: '-79.95', lonMax: '-79.15',
};

// The docs ask for 2 requests/second and no parallelism, on pain of 429.
const DS_GAP_MS = 600;
// Province-level selector from the docs' RegionId list.
const DS_REGION = 'admin.4.ca.on';
const pause = (ms) => new Promise(r => setTimeout(r, ms));

function summarise(rows, fields, limit = 8) {
  for (const r of rows.slice(0, limit)) {
    console.log('    ' + fields.map(f => r[f] ?? '—').join(' · '));
  }
  if (rows.length > limit) console.log(dim(`    …and ${rows.length - limit} more`));
  if (rows[0]) console.log(dim(`    fields present: ${Object.keys(rows[0]).join(', ')}`));
}

async function dsGet(url, headers, label) {
  const r = await get(url, { headers });
  const status = r.ok ? ok(`HTTP ${r.status}`) : bad(`HTTP ${r.status || r.error}`);
  console.log(`  ${label}: ${status} in ${r.ms}ms`);
  if (r.status === 429) console.log(`  ${bad('rate limited')} — the probe is pacing at ${DS_GAP_MS}ms; slow it further`);
  await pause(DS_GAP_MS);
  if (!r.ok) {
    if (r.text) console.log(dim(`    body: ${r.text.slice(0, 200).replace(/\s+/g, ' ')}`));
    return null;
  }
  try {
    const j = JSON.parse(r.text);
    if (j['@odata.nextLink']) console.log(dim('    more pages available (@odata.nextLink present)'));
    return j;
  } catch {
    console.log(dim(`    not JSON: ${r.text.slice(0, 200).replace(/\s+/g, ' ')}`));
    return null;
  }
}

async function probeDataStream() {
  head('DataStream — Muskoka water quality');
  const key = process.env.DATASTREAM_API_KEY;
  // The QA host lets a query be shaken out without touching production.
  const base = process.env.DATASTREAM_QA
    ? 'https://api.qa.datastream.org/v1/odata/v4'
    : 'https://api.datastream.org/v1/odata/v4';
  console.log(`  host: ${base}`);
  console.log(`  API key in env: ${key ? ok('yes') : dim('no — expect 401')}`);
  if (!key) {
    console.log(dim('  Request one via the "Request an API Key" form linked from'));
    console.log(dim('  github.com/datastreamapp/api-docs, then set DATASTREAM_API_KEY.'));
  }
  const headers = key ? { 'x-api-key': key } : {};

  // The docs show a lat/long bounding box under $filter generally, but neither
  // /Metadata nor /Locations lists Latitude or Longitude in its own "Filter By"
  // set — and filtering on them returned HTTP 400 with an empty message, so the
  // request was rejected as malformed before authentication was even reached.
  // RegionId IS in both Filter By lists, so select Ontario at the API and
  // narrow to Muskoka here.
  const region = `RegionId eq '${DS_REGION}'`;
  console.log(dim(`  filter: ${region}, narrowed to the Muskoka box in this script`));
  const inBox = (r) => r.Latitude >= +MUSKOKA_BOX.latMin && r.Latitude <= +MUSKOKA_BOX.latMax
    && r.Longitude >= +MUSKOKA_BOX.lonMin && r.Longitude <= +MUSKOKA_BOX.lonMax;

  // A bare request with no filter at all. Two quite different filters returned
  // the same 400 with an empty body, so the query may not be the problem: some
  // gateways answer an unauthenticated request with 400 rather than 401. This
  // control separates "my query is malformed" from "no key". Without it, the
  // 400 was read as a query bug once already, wrongly.
  const control = await dsGet(`${base}/Metadata?$top=1`, headers,
    'CONTROL: no filter, no select, one row');
  if (!control) {
    console.log(dim('    A bare request failing too points at credentials or the'));
    console.log(dim('    endpoint itself, not at the Muskoka query below.'));
  }

  // 1. Which datasets cover this area, and under what licence?
  const meta = await dsGet(
    `${base}/Metadata?$filter=${encodeURIComponent(region)}`
    + `&$select=${encodeURIComponent('DOI,DatasetName,DataCollectionOrganization,Citation,Licence,TemporalExtent')}`
    + '&$top=25',
    headers, 'Metadata (datasets covering Muskoka)');
  if (meta) {
    const rows = meta.value || [];
    console.log(`    ${rows.length} dataset(s)`);
    for (const r of rows) {
      console.log(`    ${r.DatasetName ?? '—'}`);
      console.log(dim(`      DOI ${r.DOI ?? '—'} · ${r.DataCollectionOrganization ?? '—'} · extent ${JSON.stringify(r.TemporalExtent ?? null)}`));
      if (r.Licence) console.log(dim(`      licence: ${String(r.Licence).slice(0, 120)}`));
    }
    if (rows[0]) console.log(dim(`    fields present: ${Object.keys(rows[0]).join(', ')}`));
  }

  // 2. Which monitoring locations sit inside the box?
  const locs = await dsGet(
    `${base}/Locations?$filter=${encodeURIComponent(region)}`
    + `&$select=${encodeURIComponent('Id,DOI,Name,Latitude,Longitude,MonitoringLocationType')}`
    + '&$top=10000',
    headers, 'Locations (Ontario)');
  let sampleLocationId = null;
  if (locs) {
    const all = locs.value || [];
    const rows = all.filter(inBox);
    console.log(`    ${all.length} in Ontario, ${rows.length} inside the Muskoka box`);
    summarise(rows, ['Id', 'Name', 'MonitoringLocationType', 'Latitude', 'Longitude'], 12);
    sampleLocationId = rows[0]?.Id ?? null;
  }

  // 3. What is actually measured at one of them, and over what period?
  if (sampleLocationId !== null) {
    const obs = await dsGet(
      `${base}/Observations?$filter=${encodeURIComponent(`LocationId eq '${sampleLocationId}'`)}`
      + `&$select=${encodeURIComponent('CharacteristicName,ResultValue,ResultUnit,ActivityStartDate,ActivityDepthHeightMeasure')}`
      + '&$top=200',
      headers, `Observations at location ${sampleLocationId}`);
    if (obs) {
      const rows = obs.value || [];
      const byChar = new Map();
      for (const r of rows) {
        const k = `${r.CharacteristicName} (${r.ResultUnit ?? 'no unit'})`;
        if (!byChar.has(k)) byChar.set(k, []);
        byChar.get(k).push(r.ActivityStartDate);
      }
      console.log(`    ${rows.length} observations across ${byChar.size} characteristic(s)`);
      for (const [k, dates] of byChar) {
        const sorted = dates.filter(Boolean).sort();
        console.log(`      ${k}: ${dates.length} readings, ${sorted[0] ?? '?'} → ${sorted[sorted.length - 1] ?? '?'}`);
      }
      if (rows[0]) console.log(dim(`    fields present: ${Object.keys(rows[0]).join(', ')}`));
    }
  } else {
    console.log(dim('  no location id available, so the Observations shape stays unknown'));
  }
}

// ── Environment Canada: can the missing spring be had another way? ──
//
// The archive holds nothing between Jan 2026 and Jun 2026 because the
// daily-mean series publishes on a long lag and this project only started
// caching realtime readings in June. Three MSC GeoMet collections the project
// has never called might carry the current year sooner. All three draw on
// HYDAT, so they may lag identically — worth confirming rather than assuming.

const EC_BASE = 'https://api.weather.gc.ca/collections';
const EC_STATION = '02EB015';

async function probeEnvironmentCanada() {
  head('Environment Canada — collections not yet used (can we get spring 2026?)');

  for (const coll of ['hydrometric-annual-peaks', 'hydrometric-annual-statistics', 'hydrometric-monthly-mean']) {
    const url = `${EC_BASE}/${coll}/items?f=json&STATION_NUMBER=${EC_STATION}&limit=500`;
    const r = await get(url);
    if (!r.ok) {
      console.log(`  ${coll}: ${bad(`HTTP ${r.status || r.error}`)}`);
      continue;
    }
    try {
      const feats = JSON.parse(r.text).features || [];
      // Year lives under different property names across these collections, so
      // look for whichever is present rather than assuming one.
      // Each collection names its date differently: annual-peaks and
      // monthly-mean use DATE, annual-statistics uses MAX_DATE/MIN_DATE. An
      // earlier version checked only DATE and reported "none parsed" for
      // annual-statistics, then still printed "has 2026: no" — a conclusion it
      // had not actually earned.
      const years = feats.map(f => {
        const p = f.properties || {};
        const d = p.YEAR ?? p.DATE ?? p.MAX_DATE ?? p.MIN_DATE ?? p.MONTH ?? null;
        return d === null ? null : String(d).substring(0, 4);
      }).filter(Boolean).map(Number).filter(Number.isFinite);
      const uniq = [...new Set(years)].sort((a, b) => a - b);
      const newest = uniq[uniq.length - 1];
      console.log(`  ${coll}: ${ok(`HTTP 200`)}, ${feats.length} features`);
      console.log(`    years present: ${uniq.length ? `${uniq[0]}–${newest}` : dim('none parsed')}`);
      console.log(uniq.length === 0
        ? `    has 2026: ${dim('unknown — no year field parsed, so this says nothing')}`
        : `    has 2026: ${uniq.includes(2026) ? ok('YES — this fills the gap') : bad('no')}`);
      if (feats[0]) console.log(dim(`    properties: ${Object.keys(feats[0].properties || {}).join(', ')}`));
    } catch (e) {
      console.log(`  ${coll}: ${dim('unparseable: ' + e.message)}`);
    }
    await pause(300);
  }

  // How far back does the realtime pool actually reach? This matters more than
  // it looks: the daily-mean series ends 2025-12-31, so realtime is the only
  // thing that could cover spring 2026, and notify.mjs caps its paging at 20
  // pages of 500 (10,000 features). At the ~4.5-minute sampling this station
  // reports, 10,000 features is about 31 days — which is exactly how far back
  // the first cached run reached. So "realtime only keeps ~30 days" and "our
  // own cap truncated it at ~31 days" predict the identical observation, and
  // nothing in the archive can tell them apart. Ask the API directly.
  head('Environment Canada — realtime retention vs. our own paging cap');

  // numberMatched is the server's total for the query, independent of limit or
  // of how many pages we choose to walk. If it exceeds 10,000, our cap is the
  // binding constraint and raising it recovers data.
  const totalUrl = `${EC_BASE}/hydrometric-realtime/items?f=json&STATION_NUMBER=${EC_STATION}&limit=1`;
  const total = await get(totalUrl);
  if (!total.ok) {
    console.log(`  total count: ${bad(`HTTP ${total.status || total.error}`)}`);
  } else {
    try {
      const j = JSON.parse(total.text);
      const matched = j.numberMatched ?? null;
      console.log(`  numberMatched for ${EC_STATION}: ${matched === null ? dim('not reported') : ok(String(matched))}`);
      if (typeof matched === 'number') {
        console.log(matched > 10000
          ? `    ${bad('our maxPages:20 x 500 = 10,000 cap is truncating this')} — raising it gets more`
          : `    ${ok('under our 10,000 cap')} — the pool itself is the limit, not our paging`);
      }
    } catch (e) {
      console.log(`  total count: ${dim('unparseable: ' + e.message)}`);
    }
  }
  await pause(300);

  // The oldest reading the pool holds, asked for directly rather than inferred
  // by walking pages until they run out.
  for (const [label, sort] of [['oldest', 'DATETIME'], ['newest', '-DATETIME']]) {
    const r = await get(`${EC_BASE}/hydrometric-realtime/items?f=json&STATION_NUMBER=${EC_STATION}&limit=1&sortby=${sort}`);
    if (!r.ok) {
      console.log(`  ${label} reading: ${bad(`HTTP ${r.status || r.error}`)}`);
      continue;
    }
    try {
      const f = (JSON.parse(r.text).features || [])[0];
      const p = f ? f.properties || {} : {};
      console.log(`  ${label} reading: ${f ? ok(String(p.DATETIME ?? dim('no DATETIME field'))) : dim('no features')}`);
      if (label === 'oldest' && f && p.DATETIME) {
        const days = Math.round((Date.now() - new Date(p.DATETIME)) / 86400000);
        console.log(`    retention: ${days} days`);
        console.log(days > 60
          ? `    ${ok('deeper than 30 days')} — spring 2026 may still be recoverable`
          : `    ${dim('about a month, as documented')} — spring 2026 is gone from this collection`);
      }
    } catch (e) {
      console.log(`  ${label} reading: ${dim('unparseable: ' + e.message)}`);
    }
    await pause(300);
  }

  // Does the collection accept a datetime range at all? If it does, backfilling
  // becomes a bounded set of small requests instead of walking every page.
  const rangeUrl = `${EC_BASE}/hydrometric-realtime/items?f=json&STATION_NUMBER=${EC_STATION}`
    + `&datetime=2026-04-01T00:00:00Z/2026-04-08T00:00:00Z&limit=10`;
  const range = await get(rangeUrl);
  if (!range.ok) {
    console.log(`  datetime range filter: ${bad(`HTTP ${range.status || range.error}`)} — unsupported, or the range is empty`);
  } else {
    try {
      const j = JSON.parse(range.text);
      const n = j.numberMatched ?? (j.features || []).length;
      console.log(`  datetime range filter (first week of April 2026): ${ok('accepted')}, ${n} readings`);
      console.log(n > 0
        ? `    ${ok('SPRING 2026 IS AVAILABLE')} — the gap can be backfilled`
        : `    ${dim('filter works but the window is empty')} — confirms the pool does not reach back that far`);
    } catch (e) {
      console.log(`  datetime range filter: ${dim('unparseable: ' + e.message)}`);
    }
  }
  await pause(300);

  // The Water Office publishes per-station realtime archives separately from
  // the OGC API. Check the rules before considering it, same as for OPG.
  head('Water Office — historical realtime downloads');
  await robots('https://wateroffice.ec.gc.ca', ['/download/', '/search/real_time_results_e.html']);

  // /search/historical_e.html searches HYDAT — the same source that stops at
  // 2025, so it cannot hold spring 2026. Water Office keeps a separate realtime
  // pool with its own retention, which is the only part worth chasing.
  //
  // The search page turned out to be a station *finder*: it declares no date
  // inputs at all, only radios choosing how to name a station, and hands off to
  // the results page. So the date range, if one exists, lives on the results
  // page for a specific station — which is why that URL is requested here,
  // built from the parameter names the finder actually declares.
  const WO = 'https://wateroffice.ec.gc.ca';

  // Every federal page carries the same canada.ca search box. Its fields say
  // nothing about this service and crowded out the ones that do.
  const SITE_SEARCH_FIELDS = new Set(['cdn', 'st', 'num', 'langs', 'st1rt', 's5bm3ts21rch', 'q']);

  async function reportPage(url, note) {
    const r = await get(url);
    const shown = url.replace(WO, '');
    console.log(`  ${shown}: ${r.ok ? ok(`HTTP ${r.status}`) : bad(`HTTP ${r.status || r.error}`)}`
      + (note ? dim(` — ${note}`) : ''));
    if (!r.ok) return;

    // Method as well as action. This is a multi-step form and each page hands
    // off to the next, so knowing the verb is what makes the next hop a
    // declared request rather than a guessed one.
    const forms = [...new Set((r.text.match(/<form\b[^>]*>/gi) || []).map(tag => {
      const attr = (n) => (tag.match(new RegExp(n + '=["\']([^"\']*)["\']', 'i')) || [])[1];
      const action = attr('action');
      return action ? `${(attr('method') || 'get').toLowerCase()} ${action}` : null;
    }).filter(Boolean))].slice(0, 8);
    const csv = [...new Set((r.text.match(/href=["']([^"']*(?:csv|download|services)[^"']*)["']/gi) || [])
      .map(m => m.replace(/.*href=["']/i, '').replace(/["']$/, '')))]
      .filter(h => !h.includes('canada.ca/en/services'))   // federal nav, not data
      .slice(0, 8);
    console.log(`    form actions: ${forms.length ? forms.join(', ') : dim('none')}`);
    console.log(`    download links: ${csv.length ? ok(csv.join(', ')) : dim('none')}`);

    // What the form declares about itself. A request built from guessed
    // parameter names is a request that has never run; these are the names the
    // page actually submits, and any min/max on a date field is the site's own
    // statement of how far its realtime pool reaches.
    const fields = [];
    for (const tag of r.text.match(/<(?:input|select)\b[^>]*>/gi) || []) {
      const attr = (name) => (tag.match(new RegExp(name + '=["\']([^"\']*)["\']', 'i')) || [])[1];
      const name = attr('name');
      if (!name || /^(csrf|_)/i.test(name) || SITE_SEARCH_FIELDS.has(name)) continue;
      const bits = [name];
      const type = attr('type'); if (type) bits.push(type);
      const value = attr('value'); if (value) bits.push(`= ${value}`);
      const min = attr('min'), max = attr('max');
      if (min || max) {
        // Highlight only where a range could answer the retention question.
        // The coordinate search declares degree and minute bounds, and painting
        // those red buries the one range that would matter.
        const dateish = /date|time|period|year/i.test(name) || /^date/i.test(type || '');
        const label = `range ${min || '?'} … ${max || '?'}`;
        bits.push(dateish ? bad(label) : dim(label));
      }
      fields.push(bits.join(' '));
    }
    const unique = [...new Set(fields)];
    console.log(`    form fields: ${unique.length ? unique.slice(0, 16).join(' | ') : dim('none beyond the site search')}`);

    // Every date-shaped string in the markup, footers and banners included.
    // Two distinct dates repeated across unrelated pages is page furniture; a
    // long list is data. Saying which is which matters — an earlier run
    // reported the same pair here and on the downloads index, and reading that
    // as a retention bound is what sent this whole thread down a false trail.
    const dates = [...new Set((r.text.match(/\b(19|20)\d{2}-\d{2}-\d{2}\b/g) || []))].sort();
    if (dates.length) {
      console.log(`    ${dates.length} distinct dates in the page text`
        + ` (${dates[0]} … ${dates[dates.length - 1]})`
        + dim(dates.length <= 3 ? ' — too few to be data; likely page furniture' : ''));
    }
    await pause(500);
  }

  await reportPage(WO + '/search/real_time_e.html', 'the station finder');
  await reportPage(WO + '/download/index_e.html');
  await reportPage(
    WO + '/search/real_time_results_e.html?search_type=station_number&station_number=02EB015',
    'Bala results — a date input with a min before 2026-06-07 would be the route in'
  );
  // The results page carries no date range either. It is a station picker whose
  // Download button relays the selection onward, so the range — if there is one
  // — lives a step further in. Every parameter here is copied from the fields
  // that page declares: results_type, the check[] value encoding the station,
  // and the name of the submit button that leads to a download.
  await reportPage(
    WO + '/search/relay_e.html?results_type=real_time&check%5B%5D=02EB015%2C1%2C%2C%2C&download=Download',
    'the download step — third hop; if this has no date range either, Water Office is out'
  );

  // MSC Datamart is explicitly open data and publishes hydrometric CSVs
  // directly, with no form to drive. Both paths guessed earlier returned 404,
  // so list the directories instead of guessing a third time. Expectations are
  // low either way: Datamart mirrors the same realtime pool that keeps 30 days.
  head('MSC Datamart — dd.weather.gc.ca hydrometric CSVs');
  const listDir = async (path) => {
    const r = await get('https://dd.weather.gc.ca' + path);
    console.log(`  ${path}: ${r.ok ? ok(`HTTP ${r.status}`) : bad(`HTTP ${r.status || r.error}`)}`);
    if (!r.ok) return [];
    const dirs = [...new Set((r.text.match(/href=["']([^"']+\/)["']/gi) || [])
      .map(m => m.replace(/.*href=["']/i, '').replace(/["']$/, '')))]
      .filter(d => !d.startsWith('/') && !d.startsWith('http'));
    const csvs = (r.text.match(/href=["'][^"']*\.csv["']/gi) || []).length;
    console.log(`    ${dirs.length} directories${dirs.length ? ': ' + dirs.slice(0, 20).join(' ') : ''}`);
    if (csvs) console.log(`    ${csvs} csv files at this level`);
    await pause(400);
    return dirs;
  };

  const top = await listDir('/');
  // The root is stamped by date, which is itself the answer about retention:
  // count the day directories and read the oldest. Then look inside the newest
  // for where hydrometric actually lives, rather than guessing a path again.
  const days = top.filter(d => /^\d{8}\/$/.test(d)).sort();
  if (days.length) {
    console.log(`  ${days.length} dated directories, ${days[0]} … ${days[days.length - 1]}`);
    console.log(dim('    the archive is a rolling window of days, so its depth is its retention'));
    const inside = await listDir('/' + days[days.length - 1]);
    const hydro = inside.find(d => /hydro/i.test(d));
    if (hydro) await listDir('/' + days[days.length - 1] + hydro);
    else console.log(dim('    no hydrometric directory inside — this feed does not carry it'));
  }
}



// ── Every Water Survey of Canada gauge in the Muskoka basin ──
//
// Two flow gauges carried the wrong town's name for months, and the home page
// ended up showing Huntsville because the first gauge in the list is dead. The
// cure is an inventory rather than another guess: ask the station collection
// for everything inside a box around the three lakes, Bracebridge, Port Carling
// and Bala, and print what Environment Canada says each one is — number, name,
// status, whether it reports in real time, drainage area — then confirm every
// "active" gauge by asking the realtime collection whether data is actually
// arriving. Names a Bala resident would look for are flagged.
const BASIN_BBOX = '-80.0,44.85,-78.85,45.65';
const BALA = { lat: 45.0131, lon: -79.6135 };
const WANTED = /BRACEBRIDGE|PORT CARLING|INDIAN RIVER|BALA|MUSQUASH|MOON RIVER|LAKE MUSKOKA|ROSSEAU|JOSEPH/i;

function kmFromBala(lat, lon) {
  const R = 6371, toRad = (d) => d * Math.PI / 180;
  const dLat = toRad(lat - BALA.lat), dLon = toRad(lon - BALA.lon);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(BALA.lat)) * Math.cos(toRad(lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function probeBasinInventory() {
  head('Water Survey of Canada — every gauge in the Muskoka basin');
  const url = `${EC_BASE}/hydrometric-stations/items?f=json&bbox=${BASIN_BBOX}&limit=500`;
  const r = await get(url, { timeout: 30000 });
  if (!r.ok) { console.log(`  stations in bbox: ${bad(`HTTP ${r.status || r.error}`)}`); return; }
  let feats;
  try { feats = JSON.parse(r.text).features || []; } catch (e) { console.log(`  unparseable: ${e.message}`); return; }
  console.log(`  ${feats.length} stations inside ${BASIN_BBOX}`);
  if (feats[0]) console.log(dim(`    properties: ${Object.keys(feats[0].properties || {}).join(', ')}`));

  const rows = feats.map(f => {
    const p = f.properties || {};
    const c = f.geometry?.coordinates || [];
    return {
      id: p.STATION_NUMBER || f.id, name: p.STATION_NAME || '?',
      status: p.STATUS_EN || '?', realtime: p.REAL_TIME, area: p.DRAINAGE_AREA_GROSS,
      lat: c[1], lon: c[0],
      km: (Number.isFinite(c[0]) && Number.isFinite(c[1])) ? kmFromBala(c[1], c[0]) : null,
    };
  }).sort((a, b) => (a.km ?? 1e9) - (b.km ?? 1e9));

  console.log('  number    km  status        rt   area km²  name');
  for (const s of rows) {
    const flag = WANTED.test(s.name) ? ok(' ◀') : '';
    const line = `  ${s.id.padEnd(8)} ${s.km === null ? '   ?' : String(Math.round(s.km)).padStart(4)}  ${String(s.status).padEnd(13)} ${String(s.realtime ?? '?').padEnd(4)} ${String(s.area ?? '').padStart(9)}  ${s.name}${flag}`;
    console.log(/active/i.test(s.status) ? line : dim(line));
  }

  // "Active" is a flag; data arriving is a fact. Ask the realtime collection
  // for each active gauge — how many readings it holds and the newest one.
  const active = rows.filter(s => /active/i.test(s.status));
  console.log(`\n  realtime check on the ${active.length} active gauges:`);
  for (const s of active) {
    const rr = await get(`${EC_BASE}/hydrometric-realtime/items?f=json&STATION_NUMBER=${s.id}&limit=1&sortby=-DATETIME`, { timeout: 20000 });
    let note = bad(`HTTP ${rr.status || rr.error}`);
    if (rr.ok) {
      try {
        const j = JSON.parse(rr.text);
        const f = (j.features || [])[0];
        const p = f ? f.properties || {} : {};
        const has = ['LEVEL', 'DISCHARGE'].filter(k => p[k] !== null && p[k] !== undefined);
        note = f
          ? `${ok(String(j.numberMatched ?? '?').padStart(5) + ' readings')}, newest ${String(p.DATETIME || '?').slice(0, 16)}, carries ${has.join(' + ') || 'neither LEVEL nor DISCHARGE'}`
          : bad('no realtime readings at all');
      } catch (e) { note = dim('unparseable'); }
    }
    console.log(`    ${s.id}  ${s.name.padEnd(46).slice(0, 46)}  ${note}`);
    await pause(250);
  }

  const towns = ['BRACEBRIDGE', 'PORT CARLING', 'INDIAN RIVER', 'BALA', 'MUSQUASH', 'MOON RIVER'];
  console.log('\n  by name:');
  for (const t of towns) {
    const hits = rows.filter(s => s.name.toUpperCase().includes(t));
    console.log(`    ${t.padEnd(13)} ${hits.length ? hits.map(h => `${h.id} (${h.status})`).join(', ') : bad('no station carries this name')}`);
  }
}

// ── Copernicus / ESA Lakes_cci, and local ice-out records ──
//
// Two questions, both unanswerable from the sandbox because every host below
// is blocked there. Is Lake Muskoka one of the ~2,000 lakes in the ESA Lakes
// Climate Change Initiative product (lake-specific surface temperature and
// ice cover, 1 km, 1990s to present)? Their published metadata CSV lists every
// lake by name, so this greps it rather than guessing. And where do
// human-kept ice-out dates for these lakes live? Three pages are known to
// carry them; report what each actually contains, robots.txt first.

const LAKES_CCI_META = 'https://climate.esa.int/documents/2607/lakescci_v2.1.0_metadata.csv';
const OUR_LAKES = /muskoka|rosseau|joseph|lake of bays|simcoe|nipissing/i;

// Strip markup and pull out anything that reads as "<year> … <Month day>" or
// "<Month day> … <year>", the two ways a hand-kept ice-out table is written.
function extractYearDates(html) {
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const MONTH = '(January|February|March|April|May|June|November|December|Jan|Feb|Mar|Apr|Jun|Nov|Dec)\\.?';
  const found = new Map();
  for (const re of [
    // Year first, as a table reads: only space or punctuation between the year
    // and the month, which is what adjacent cells flatten to. Letters between
    // them mean prose, and "2018 and on April 8" is exactly the pairing to
    // refuse. The day may carry an ordinal ("April 1st"); without allowing it
    // the word boundary fails on the "s".
    new RegExp('\\b((?:18|19|20)\\d{2})\\b[^0-9A-Za-z]{0,12}' + MONTH + '\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b', 'gi'),
    // Date first, as prose reads: "May 4, 2018". A comma or period must sit
    // between day and year, so two flattened table cells ("April 17 2010")
    // never pair one row's date with the next row's year.
    new RegExp(MONTH + '\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*[,.]\\s*((?:18|19|20)\\d{2})\\b', 'gi'),
  ]) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const year = m[1].length === 4 ? m[1] : m[3];
      const month = m[1].length === 4 ? m[2] : m[1];
      const day = m[1].length === 4 ? m[3] : m[2];
      if (!found.has(year)) found.set(year, `${month} ${day}`);
    }
  }
  return [...found.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

async function probeIceAndCopernicus() {
  head('ESA Lakes_cci / Copernicus — is Lake Muskoka one of the ~2,000 lakes?');
  const r = await get(LAKES_CCI_META, { timeout: 60000 });
  if (!r.ok) {
    console.log(`  metadata csv: ${bad(`HTTP ${r.status || r.error}`)}`);
  } else {
    const lines = r.text.split(/\r?\n/).filter(Boolean);
    const header = lines[0];
    console.log(`  metadata csv: ${ok(`HTTP ${r.status}`)}, ${lines.length - 1} lakes`);
    console.log(dim(`    columns: ${header.slice(0, 200)}`));
    const canada = lines.filter(l => /canada/i.test(l)).length;
    console.log(`    rows mentioning Canada: ${canada}`);
    const hits = lines.slice(1).filter(l => OUR_LAKES.test(l));
    console.log(hits.length
      ? `    ${ok(`${hits.length} matching rows:`)}\n${hits.map(h => '      ' + h.slice(0, 220)).join('\n')}`
      : `    ${bad('no row matches Muskoka, Rosseau, Joseph, Lake of Bays, Simcoe or Nipissing')} — the lake is not in the product`);
    // Size context: what is the smallest lake they include? Area column, if any.
    const cols = header.split(',').map(c => c.trim().toLowerCase());
    const areaIdx = cols.findIndex(c => /area/.test(c));
    if (areaIdx >= 0) {
      const areas = lines.slice(1).map(l => parseFloat(l.split(',')[areaIdx])).filter(Number.isFinite).sort((a, b) => a - b);
      if (areas.length) console.log(`    area column "${cols[areaIdx]}": smallest ${areas[0]}, median ${areas[areas.length >> 1]} (Lake Muskoka is about 120 km²)`);
    }
  }
  await pause(500);

  head('Ice-out records kept by people — what each page actually holds');
  const pages = [
    ['http://jarvisgroupmuskoka.ca', '/reports/a-century-of-ice-out-dates-in-muskoka/', 'Jarvis Group — "A Century of Ice-Out Dates in Muskoka" (Lake Muskoka)'],
    ['https://echolakeassociation.ca', '/ice-in-ice-out-data', 'Echo Lake Association — ice in / ice out since 2009'],
    ['https://skeletonlake.ca', '/When-the-ice-went-out', 'Skeleton Lake Cottagers — the day the ice went out'],
  ];
  for (const [origin, path, label] of pages) {
    console.log(`  ${label}`);
    await robots(origin, path);
    const pg = await get(origin + path, { timeout: 30000 });
    console.log(`  ${path}: ${pg.ok ? ok(`HTTP ${pg.status}`) : bad(`HTTP ${pg.status || pg.error}`)}`);
    if (!pg.ok) { await pause(500); continue; }
    const tables = (pg.text.match(/<table\b/gi) || []).length;
    const rows = (pg.text.match(/<tr\b/gi) || []).length;
    const pairs = extractYearDates(pg.text);
    console.log(`    ${tables} tables, ${rows} rows; ${pairs.length} year→date pairs found`);
    if (pairs.length) {
      console.log(`    span ${pairs[0][0]} … ${pairs[pairs.length - 1][0]}`);
      console.log('    ' + pairs.map(([y, d]) => `${y}: ${d}`).join(' | '));
    }
    // "ice in" as well as "ice out"? Say which words the page uses.
    const words = ['ice in', 'ice-in', 'ice out', 'ice-out', 'freeze', 'break-up', 'breakup'].filter(w => new RegExp(w, 'i').test(pg.text));
    console.log(dim(`    terms on page: ${words.join(', ') || 'none of the usual ones'}`));

    // The first run found two of these pages "empty": HTTP 200, no tables, not
    // even the words "ice out" in the markup. That means the content is put
    // there by script, or lives in an embedded document or image. Say which,
    // and list anything embedded that a runner could fetch directly instead.
    const bodyText = pg.text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (bodyText.length < 600) {
      console.log(`    ${bad('raw HTML carries almost no text')} (${bodyText.length} chars) — rendered by script; a plain fetch cannot read it`);
    }
    const attr = (re) => [...new Set([...pg.text.matchAll(re)].map(m => m[1]))];
    const docs = attr(/(?:src|href)=["']([^"']+\.(?:pdf|png|jpe?g|gif|webp|csv|xlsx?)(?:\?[^"']*)?)["']/gi)
      .filter(u => !/logo|icon|favicon|sprite|avatar|banner|header|footer|arrow|button/i.test(u)).slice(0, 12);
    const frames = attr(/<iframe\b[^>]*\bsrc=["']([^"']+)["']/gi).slice(0, 6);
    const sheets = [...new Set((pg.text.match(/https?:\/\/docs\.google\.com\/[^"'\s<>]+/g) || []))].slice(0, 4);
    const scripts = attr(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi).filter(u => /wix|squarespace|static\.parastorage|wp-content\/plugins/i.test(u)).slice(0, 3);
    if (docs.length) console.log(`    embedded documents/images: ${docs.join(' | ')}`);
    if (frames.length) console.log(`    iframes: ${frames.join(' | ')}`);
    if (sheets.length) console.log(`    google docs/sheets: ${sheets.join(' | ')}`);
    if (scripts.length) console.log(dim(`    platform hints: ${scripts.join(' | ')}`));
    // Where there ARE tables but the extractor found little, show what the
    // cells actually say so the next pattern is written against them.
    if (tables > 0 && pairs.length < 5) {
      const cells = [...pg.text.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)]
        .map(m => m[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
      console.log(`    first table cells: ${cells.slice(0, 40).join(' · ').slice(0, 700)}`);
    }
    await pause(700);
  }
}

// A sandbox egress proxy also answers 403, which looks identical to a service
// refusing us. Check a host that is certainly reachable and certainly public
// first, so a blocked environment is reported as such instead of being
// misread as "the API needs a key".
async function egressWorks() {
  const r = await get('https://api.weather.gc.ca/collections?f=json', { timeout: 10000 });
  return r.ok;
}

async function main() {
  console.log('Probing prospective data sources. Writes nothing; reports only.');
  console.log(dim(`Run at ${new Date().toISOString()}`));

  if (!await egressWorks()) {
    console.log(`\n${bad('This environment cannot reach the open internet.')}`);
    console.log('A control request to api.weather.gc.ca — public, no auth — also failed,');
    console.log('so every 403 below is this network, not the service. Run the');
    console.log('"Probe data sources" Action on a GitHub runner instead.');
  }

  await probeEnvironmentCanada();
  await probeBasinInventory();
  await probeIceAndCopernicus();
  await probeOpg();
  await probeDataStream();
  console.log(`\n${'─'.repeat(70)}`);
  console.log('Done. Design the integration against what is printed above,');
  console.log('not against what the API was assumed to return.');
}

main().catch(e => { console.error('Probe failed:', e); process.exit(1); });
