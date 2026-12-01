// AI 어제 이슈 뉴스 1순위: 언론사 RSS(기사 목록 XML)에서 전날 기사 제목을 받는다. 실패하면 GDELT 를 쓴다(news.ts).
// 교수님 질문(왜 검색 API 를 쓰나, RSS 는?)으로 검토(2026-12-01). RSS 는 키가 없고 GDELT 처럼 429 로 막히지 않는다.
// 이용 조건: 언론사 RSS 는 대체로 개인·비상업 이용만 허용한다(연합뉴스는 RSS 페이지에 명시).
// MarketPeek 은 출시하지 않는 학교 프로젝트라 쓰고, 화면에 출처(credit)와 원문 링크(sources)를 표시한다. 출시하면 언론사 허가가 필요하다.
// Workers 에는 XML 파서(DOMParser)가 없어서 <item> 안의 title·link·pubDate 만 정규식으로 꺼낸다.
import { GDELT_QUERY, type Headline } from './news';

export interface RssFeed {
  /// 화면 출처에 보이는 이름.
  name: string;
  site: string;
  /// 검색 RSS(Google 뉴스)는 days 에 따라 주소가 바뀐다.
  url: string | ((days: number) => string);
  /// 이 RSS 에서 쓰는 기사 수 상한(한 곳이 목록을 다 차지하지 않게).
  limit: number;
}

/// Google 뉴스 검색 RSS: GDELT 와 같은 검색어(sourcelang 은 hl·gl 로 대신). when:1d 는 최근 하루.
export function googleNewsUrl(days: number): string {
  const q = `${GDELT_QUERY.replace(/\s*sourcelang:\S+/, '')} when:${days}d`;
  return `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
}

/// 2026-12-01 실제로 받아 본 RSS. 11/30 월 미국장(한국 12/1 7시 기준 24시간) 기사 수: Google 뉴스 검색 100개 중 다수, CNBC 주요 17,
/// MarketWatch 7, CoinDesk 17. 언론사 RSS 에는 그날 증시 마감 기사가 없었고(CNBC RSS 14개 확인), Google 뉴스 검색에는
/// "Wall Street ends up, led by rebounding Alphabet"(Reuters) 같은 마감 기사가 있어 맨 앞에 둔다.
/// CNBC Economy 는 하루 1~2개뿐이지만 경제지표 기사가 여기 나온다. MarketWatch MarketPulse·Real-time Headlines 는 2025 년에 멈춰 있어 뺐다.
export const RSS_FEEDS: readonly RssFeed[] = [
  { name: 'Google News', site: 'https://news.google.com/', url: googleNewsUrl, limit: 10 },
  { name: 'CNBC', site: 'https://www.cnbc.com/', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html', limit: 8 },
  { name: 'CNBC', site: 'https://www.cnbc.com/', url: 'https://www.cnbc.com/id/20910258/device/rss/rss.html', limit: 3 },
  { name: 'MarketWatch', site: 'https://www.marketwatch.com/', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', limit: 4 },
  { name: 'CoinDesk', site: 'https://www.coindesk.com/', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', limit: 5 },
];

/// RSS 에서 이만큼도 못 받으면(주소가 없어짐, 막힘, 기사가 너무 적음) GDELT 로 넘어간다.
export const RSS_MIN_HEADLINES = 5;
/// GDELT 처럼 최대 25개.
export const RSS_LIMIT = 25;

export interface RssItem {
  title: string;
  url: string;
  published: Date;
  /// Google 뉴스처럼 여러 매체를 모은 RSS 의 실제 매체(<source url="...">이름</source>).
  source?: { name: string; url: string };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/// CDATA 를 벗기고 &amp; &#x2019; 같은 문자 표기를 글자로 바꾼다.
export function xmlText(raw: string): string {
  const cdata = raw.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  const s = cdata ? cdata[1] : raw;
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(item: string, name: string): string | undefined {
  return item.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1];
}

/// RSS 2.0 XML 에서 제목·링크·발행 시각이 모두 있는 기사만.
export function parseRss(xml: string): RssItem[] {
  const out: RssItem[] = [];
  for (const [, item] of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/g)) {
    const title = xmlText(tag(item, 'title') ?? '');
    const url = xmlText(tag(item, 'link') ?? '');
    const published = new Date(xmlText(tag(item, 'pubDate') ?? ''));
    if (!title || !/^https?:\/\//.test(url) || Number.isNaN(published.getTime())) continue;
    const src = item.match(/<source\s+url="([^"]*)"[^>]*>([\s\S]*?)<\/source>/);
    const source = src ? { name: xmlText(src[2]), url: xmlText(src[1]) } : undefined;
    // Google 뉴스 제목은 끝에 " - 매체 이름" 이 붙어 있다.
    const clean = source?.name && title.endsWith(` - ${source.name}`) ? title.slice(0, -(source.name.length + 3)) : title;
    out.push({ title: clean, url, published, ...(source ? { source } : {}) });
  }
  return out;
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/// GDELT 와 같은 모양(UTC, YYYYMMDDTHHMMSSZ).
function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/// RSS 하나. 실패(연결 오류, 200 이 아님)면 빈 배열.
async function fetchFeed(feed: RssFeed, days: number, fetchFn: typeof fetch): Promise<RssItem[]> {
  try {
    const url = typeof feed.url === 'string' ? feed.url : feed.url(days);
    const res = await fetchFn(url, { headers: { 'User-Agent': 'MarketPeek-server/1.0', Accept: 'application/rss+xml, application/xml, text/xml' } });
    if (!res.ok) throw new Error(`rss ${res.status}`);
    return parseRss(await res.text());
  } catch (e) {
    console.warn(`rss ${feed.name} failed: ${String(e)}`);
    return [];
  }
}

export interface RssResult {
  headlines: Headline[];
  /// 실제로 기사를 쓴 언론사(중복 없이, RSS_FEEDS 순서).
  used: RssFeed[];
}

/// 최근 days 일(now 기준) 기사 제목을 RSS 에서 모은다. 언론사마다 limit 까지, 번갈아 가며 섞고(한 곳이 앞을 다 차지하지 않게),
/// 같은 제목은 하나만, 최대 RSS_LIMIT 개.
export async function fetchRssHeadlines(
  days: number, now: Date, fetchFn: typeof fetch = fetch, feeds: readonly RssFeed[] = RSS_FEEDS,
): Promise<RssResult> {
  const since = now.getTime() - days * 24 * 60 * 60 * 1000;
  const lists = await Promise.all(feeds.map(async (feed) => {
    const items = (await fetchFeed(feed, days, fetchFn))
      .filter((i) => i.published.getTime() >= since && i.published.getTime() <= now.getTime())
      .sort((a, b) => b.published.getTime() - a.published.getTime())
      .slice(0, feed.limit);
    return { feed, items };
  }));

  const seen = new Set<string>();
  const headlines: Headline[] = [];
  const used = new Set<RssFeed>();
  for (let i = 0; headlines.length < RSS_LIMIT && lists.some((l) => i < l.items.length); i++) {
    for (const { feed, items } of lists) {
      const it = items[i];
      if (!it || headlines.length >= RSS_LIMIT) continue;
      const key = it.title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      used.add(feed);
      headlines.push({ title: it.title, url: it.url, domain: domainOf(it.source?.url || it.url), seenDate: stamp(it.published) });
    }
  }
  const names = new Set<string>();
  return { headlines, used: [...used].filter((f) => !names.has(f.name) && names.add(f.name)) };
}

/// 화면에 보일 출처. 예: { name: 'Google News · CNBC · MarketWatch · CoinDesk', url: 'https://news.google.com/' }.
/// 기사마다의 실제 매체와 원문 링크는 sources 에 있다.
export function rssCredit(used: readonly RssFeed[]): { name: string; url: string } {
  return { name: used.map((f) => f.name).join(' · '), url: used[0]?.site ?? '' };
}
