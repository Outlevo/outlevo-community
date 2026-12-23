import type { App } from './app.js';
import { logEvent } from './db.js';
import { CONTROL, type Page } from './fetcher.js';

// Hiring signals from public job boards. A company that is hiring for a role is often buying for it, and a posting is a
// dated, quotable fact. Greenhouse, Lever, Ashby, Recruitee and Workable publish every board as public JSON, Personio as public XML. A board counts only when the
// company's own website links to it, so a posting is never pinned on the wrong company. No model call and no key.
//
//   Greenhouse  boards.greenhouse.io/<token>, job-boards.greenhouse.io/<token>  →  boards-api.greenhouse.io/v1/boards/<token>/jobs
//               {jobs: [{title, absolute_url, location: {name}, updated_at, first_published?}]}
//   Lever       jobs.lever.co/<slug>  →  api.lever.co/v0/postings/<slug>?mode=json&limit=100   [{text, hostedUrl, createdAt (ms), categories: {location}}]
//   Ashby       jobs.ashbyhq.com/<name>  →  api.ashbyhq.com/posting-api/job-board/<name>   {jobs: [{title, jobUrl, location, publishedAt}]}
//   Recruitee   <name>.recruitee.com  →  <name>.recruitee.com/api/offers/
//               {offers: [{title, careers_url, location, locations: [{city, state, country}], published_at: "2026-11-16 16:33:49 UTC", company_name}]}
//               careers_url is often on the company's own careers domain (careers.<domain>), which safeUrl() allows.
//   Workable    apply.workable.com/<account>  →  apply.workable.com/api/v1/widget/accounts/<account>   (GET; the v3 jobs API needs a POST)
//               {name, jobs: [{title, url: apply.workable.com/j/<shortcode>, published_on: "2026-05-29", city, state, country, locations}]}
//   Personio    <name>.jobs.personio.de (or .com)  →  <name>.jobs.personio.de/xml?language=en   (text/xml, no key, no paging)
//               <workzag-jobs><position><id/><subcompany/><office/><additionalOffices><office/></additionalOffices><name/>
//               <createdAt>2026-12-03T10:48:46+00:00</createdAt><applyUrl>https://<name>.jobs.personio.de/job/<id></applyUrl></position>
//               An unknown or closed board is a 404 HTML page (no board, not "no roles"); a board with no openings has no <position>.
//               robots.txt is per board and checked like any other host. Format from issue #32 (checked live 2026-12-22/23).
// SmartRecruiters is left out on purpose: api.smartrecruiters.com/robots.txt disallows every crawler but LinkedIn's.

export type Board = { kind: 'greenhouse' | 'lever' | 'ashby' | 'recruitee' | 'workable' | 'personio'; token: string; eu?: boolean };
export type Posting = { title: string; url: string; location: string | null; posted_at: string | null };

/** A posting counts this long after its date; one with no date counts while it is listed. */
export const FRESH_DAYS = 60;
/** At most this many postings become facts: the newest. */
export const MAX_POSTINGS = 5;

const PATTERNS: Array<[Board['kind'], RegExp]> = [
  ['greenhouse', /^https?:\/\/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board(?:\/js)?\?for=)?([a-z0-9](?:[a-z0-9_-]{0,78}[a-z0-9])?)(?:[/?#&]|$)/i],
  ['lever', /^https?:\/\/jobs\.lever\.co\/([a-z0-9](?:[a-z0-9_.-]{0,78}[a-z0-9])?)(?:[/?#]|$)/i],
  ['ashby', /^https?:\/\/jobs\.ashbyhq\.com\/([a-z0-9](?:[a-z0-9_.%-]{0,78}[a-z0-9])?)(?:[/?#]|$)/i],
  // The board is the subdomain, so the token is a DNS label: letters, digits and inner hyphens only
  ['recruitee', /^https?:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.recruitee\.com(?:[/?#:]|$)/i],
  ['workable', /^https?:\/\/apply\.workable\.com\/([a-z0-9](?:[a-z0-9_-]{0,78}[a-z0-9])?)(?:[/?#]|$)/i],
  ['personio', /^https?:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.jobs\.personio\.(?:de|com)(?:[/?#:]|$)/i],
];
/** Tokens that are a board host's own pages, not a company's board. */
const NOT_BOARDS = ['embed', 'jobs', 'api', 'j', 'www', 'app', 'careers', 'support', 'help', 'blog', 'docs', 'status'];
const HOSTS: Record<Board['kind'], RegExp> = {
  greenhouse: /(^|\.)greenhouse\.io$/i, lever: /(^|\.)lever\.co$/i, ashby: /(^|\.)ashbyhq\.com$/i,
  recruitee: /(^|\.)recruitee\.com$/i, workable: /^apply\.workable\.com$/i, personio: /\.jobs\.personio\.(de|com)$/i,
};
/** Boards where every company is a subdomain of one host: only this board's own subdomain counts as the board. */
const OWN_SUBDOMAIN: Partial<Record<Board['kind'], (token: string, host: string) => boolean>> = {
  recruitee: (t, host) => host === `${t}.recruitee.com`,
  personio: (t, host) => host === `${t}.jobs.personio.de` || host === `${t}.jobs.personio.com`,
};

/** The job boards the company's own pages link to, at most two. */
export function boardsIn(pages: Page[]): Board[] {
  const out = new Map<string, Board>();
  for (const link of pages.flatMap((p) => p.links)) {
    for (const [kind, re] of PATTERNS) {
      const m = re.exec(link);
      if (m && !NOT_BOARDS.includes(m[1]!.toLowerCase())) out.set(`${kind}:${m[1]!.toLowerCase()}`, { kind, token: m[1]!.toLowerCase(), ...(kind === 'greenhouse' && /\.eu\.greenhouse\.io/i.test(link) ? { eu: true } : {}) });
    }
  }
  return [...out.values()].slice(0, 2);
}

const alnum = (s: string | null | undefined) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
/**
 * Whether a board is this company's: its token is the company's domain label or name ("northwind", "northwind-hq",
 * "northwindinc"). A site also links to its investors', customers' and partners' boards, and those are not its jobs.
 */
export function boardIsTheirs(b: Board, domain: string, name: string | null): boolean {
  const token = alnum(b.token);
  return [domain.split('.')[0], name].map(alnum).filter((x) => x.length >= 3).some((x) => token === x || (x.length >= 4 && (token.startsWith(x) || x.startsWith(token)) && Math.abs(token.length - x.length) <= 6));
}

export const boardApi = (b: Board) => b.kind === 'greenhouse' ? `https://boards-api.${b.eu ? 'eu.' : ''}greenhouse.io/v1/boards/${encodeURIComponent(b.token)}/jobs`
  : b.kind === 'lever' ? `https://api.lever.co/v0/postings/${encodeURIComponent(b.token)}?mode=json&limit=100`
  : b.kind === 'recruitee' ? `https://${b.token}.recruitee.com/api/offers/`
  : b.kind === 'workable' ? `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(b.token)}`
  : b.kind === 'personio' ? `https://${b.token}.jobs.personio.de/xml?language=en` : `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(b.token)}`;
const boardPage = (b: Board) => b.kind === 'greenhouse' ? `https://boards.greenhouse.io/${b.token}` : b.kind === 'lever' ? `https://jobs.lever.co/${b.token}`
  : b.kind === 'recruitee' ? `https://${b.token}.recruitee.com/` : b.kind === 'personio' ? `https://${b.token}.jobs.personio.de/` : b.kind === 'workable' ? `https://apply.workable.com/${b.token}/` : `https://jobs.ashbyhq.com/${b.token}`;

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(CONTROL, '').replace(/\s+/g, ' ').trim().slice(0, max) : '') || null;
const when = (v: unknown) => {
  // Recruitee writes "2026-11-16 16:33:49 UTC"; read it as ISO rather than trusting the engine's lenient parser
  const s = typeof v === 'string' ? v.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?) UTC$/, '$1T$2Z') : v;
  const d = typeof s === 'number' ? new Date(s) : typeof s === 'string' ? new Date(s) : null;
  return d && !Number.isNaN(+d) ? d.toISOString().slice(0, 10) : null;
};
/** A posting links to the board's own host or to the company's site; anything else is the board's page. Text from a board is untrusted. */
function safeUrl(raw: unknown, b: Board, domain: string) {
  try {
    const u = new URL(String(raw));
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    // On Recruitee and Personio every company is a subdomain of the same host, so only this board's own subdomain counts
    const own = OWN_SUBDOMAIN[b.kind];
    const board = own ? own(b.token, host) : HOSTS[b.kind].test(host);
    if (u.protocol === 'https:' && (board || host === domain || host.endsWith(`.${domain}`))) return u.href;
  } catch { /* not a URL */ }
  return boardPage(b);
}

/** "City, State, Country" for each of a posting's places, when it has no location line of its own. Hidden places stay hidden. */
const places = (v: unknown) => (Array.isArray(v) ? v : []).filter((p) => p && p.hidden !== true).slice(0, 5)
  .map((p) => [p.city || p.name, p.state ?? p.region, p.country].map((x) => text(x, 60)).filter(Boolean).join(', ')).filter(Boolean).join('; ');

/** Personio's XML as the plain objects the other boards give: one per <position>, its offices in one line. */
const decodeXml = (s: string) => s.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) % 0x110000))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const xmlTag = (xml: string, name: string) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(xml); return m ? decodeXml(m[1]!.trim()) : null; };
function personioPositions(xml: string): Array<Record<string, unknown>> {
  return [...xml.slice(0, 5_000_000).matchAll(/<position>([\s\S]*?)<\/position>/gi)].slice(0, 500).map((m) => {
    const p = m[1]!.replace(/<jobDescriptions>[\s\S]*?<\/jobDescriptions>|<jobDescriptionCombined>[\s\S]*?<\/jobDescriptionCombined>/gi, '');
    const extra = /<additionalOffices>([\s\S]*?)<\/additionalOffices>/i.exec(p)?.[1] ?? '';
    const main = xmlTag(p.replace(/<additionalOffices>[\s\S]*?<\/additionalOffices>/gi, ''), 'office');
    const offices = [main, ...[...extra.matchAll(/<office>([\s\S]*?)<\/office>/gi)].map((o) => decodeXml(o[1]!.trim()))]
      .filter((o, i, all): o is string => Boolean(o) && all.indexOf(o) === i).slice(0, 5);
    const id = xmlTag(p, 'id');
    return { title: xmlTag(p, 'name'), id, location: offices.join('; ') || null, createdAt: xmlTag(p, 'createdAt'), applyUrl: xmlTag(p, 'applyUrl') };
  });
}

/** The board's postings, as the API gives them, in one shape. Anything unreadable is left out. */
export function parseBoard(b: Board, body: unknown, domain: string, now = new Date()): Posting[] {
  if (b.kind === 'personio') body = typeof body === 'string' && /<workzag-jobs/i.test(body) ? { jobs: personioPositions(body) } : null;
  const list = (b.kind === 'lever' ? body : b.kind === 'recruitee' ? (body as { offers?: unknown } | null)?.offers : (body as { jobs?: unknown } | null)?.jobs) as unknown;
  if (!Array.isArray(list)) return [];
  const out: Posting[] = [];
  const today = now.toISOString().slice(0, 10);
  for (const raw of list.slice(0, 500)) {
    if (!raw || typeof raw !== 'object') continue;
    const j = raw as Record<string, any>;
    const title = text(b.kind === 'lever' ? j.text : j.title, 160);
    if (!title) continue;
    const location = text(b.kind === 'greenhouse' ? j.location?.name : b.kind === 'lever' ? j.categories?.location
      : b.kind === 'recruitee' ? (j.location || places(j.locations))
      : b.kind === 'workable' ? ([j.city, j.state, j.country].map((x) => text(x, 60)).filter(Boolean).join(', ') || places(j.locations)) : (j.location ?? j.locationName), 120);
    // Personio's office is the name the company typed ("Munich", "HQ"), not an address: it is shown as written
    // Greenhouse's updated_at moves on any edit, so an old role would look new: only the first publication counts. A date in the future is no date.
    // Recruitee's updated_at moves on edits too: published_at is the date
    const date = when(b.kind === 'greenhouse' ? j.first_published : b.kind === 'lever' ? j.createdAt : b.kind === 'recruitee' ? j.published_at : b.kind === 'workable' ? j.published_on : b.kind === 'personio' ? j.createdAt : j.publishedAt);
    const posted = date && date <= today ? date : null;
    out.push({ title, location, posted_at: posted, url: safeUrl(b.kind === 'greenhouse' ? j.absolute_url : b.kind === 'lever' ? j.hostedUrl : b.kind === 'recruitee' ? j.careers_url : b.kind === 'workable' ? j.url
      : b.kind === 'personio' ? (j.applyUrl || (typeof j.id === 'string' && /^\d{1,12}$/.test(j.id) ? `https://${b.token}.jobs.personio.de/job/${j.id}` : null)) : j.jobUrl, b, domain) });
  }
  return out;
}

/** The newest dated postings still fresh, at most MAX_POSTINGS. An undated one says nothing about now. */
export function freshPostings(postings: Posting[], now: Date): Posting[] {
  const cutoff = new Date(+now - FRESH_DAYS * 86_400_000).toISOString().slice(0, 10);
  return postings.filter((p) => p.posted_at && p.posted_at >= cutoff)
    .sort((x, y) => (y.posted_at ?? '').localeCompare(x.posted_at ?? '')).slice(0, MAX_POSTINGS);
}

export type HiringFact = { kind: 'hiring'; text: string; quote: string; source_url: string; published_at: string | null };

/**
 * Hiring facts for a company from the job boards its own pages link to. The quote is the job title as the board lists
 * it, and the source is the posting. Never fails the research: a board that cannot be read gives nothing.
 */
export async function hiringFacts(a: App, domain: string, pages: Page[], name: string | null = null): Promise<HiringFact[]> {
  const facts: HiringFact[] = [];
  for (const b of boardsIn(pages)) {
    if (!boardIsTheirs(b, domain, name)) { logEvent(a.db, a.now(), 'company.job_board_skipped', { domain, board: b.kind, token: b.token, reason: 'not their name' }); continue; }
    // Personio is XML; a 404 there is a closed or unknown board, which reads as nothing like any unreadable board
    const body = await (b.kind === 'personio' ? a.fetchText(boardApi(b)) : a.fetchJson(boardApi(b))).catch(() => null);
    if (body === null) { logEvent(a.db, a.now(), 'company.job_board_unread', { domain, board: b.kind }); continue; }
    // Greenhouse and Recruitee name the company on each posting, Workable on the board: it has to be this one too
    const first = b.kind === 'greenhouse' ? (body as { jobs?: Array<{ company_name?: unknown }> }).jobs?.[0]?.company_name
      : b.kind === 'recruitee' ? (body as { offers?: Array<{ company_name?: unknown }> }).offers?.[0]?.company_name
      : b.kind === 'workable' ? (body as { name?: unknown }).name : null;
    if (typeof first === 'string' && !boardIsTheirs({ ...b, token: first }, domain, name)) { logEvent(a.db, a.now(), 'company.job_board_skipped', { domain, board: b.kind, token: b.token, reason: 'another company name' }); continue; }
    const fresh = freshPostings(parseBoard(b, body, domain, a.now()), a.now());
    for (const p of fresh) facts.push({ kind: 'hiring', text: `Hiring: ${p.title}${p.location ? ` (${p.location})` : ''}`, quote: p.title, source_url: p.url, published_at: p.posted_at });
    logEvent(a.db, a.now(), 'company.job_board', { domain, board: b.kind, postings: fresh.length });
  }
  return facts.slice(0, MAX_POSTINGS);
}
