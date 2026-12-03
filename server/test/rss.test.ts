// 언론사 RSS 뉴스 테스트: XML 읽기, 날짜 거르기, 섞기, 실패하면 GDELT. 실제 RSS 는 부르지 않는다.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchNews } from '../src/news';
import { fetchRssHeadlines, googleNewsUrl, parseRss, RSS_FEEDS, RSS_LIMIT, rssCredit, xmlText, type RssFeed } from '../src/rss';

afterEach(() => vi.restoreAllMocks());
const quiet = () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
};
const noWait = async () => {};
const now = new Date('2026-11-30T22:00:00Z'); // 한국 12/1 7시

/// RSS 2.0 모양. CNBC 는 &apos;, MarketWatch 는 &#x2019;, CoinDesk 는 CDATA 를 쓴다(2026-12-01 실제 응답).
function rss(items: { title: string; link: string; date: string }[]): string {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>${items.map((i) =>
    `<item><link>${i.link}</link><title>${i.title}</title><pubDate>${i.date}</pubDate></item>`).join('')}</channel></rss>`;
}
const xmlRes = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'application/rss+xml' } });

describe('RSS 읽기', () => {
  it('CDATA·문자 표기를 글자로', () => {
    expect(xmlText('<![CDATA[Bitcoin falls 5%]]>')).toBe('Bitcoin falls 5%');
    expect(xmlText('Nvidia&apos;s S&amp;P 500 weight')).toBe("Nvidia's S&P 500 weight");
    expect(xmlText('Dow&#x2019;s  worst &#8212; day')).toBe('Dow’s worst — day');
  });

  it('제목·링크·시각이 모두 있는 기사만', () => {
    const items = parseRss(rss([
      { title: 'Stocks rise', link: 'https://www.cnbc.com/a', date: 'Mon, 30 Nov 2026 21:10:00 GMT' },
      { title: '', link: 'https://www.cnbc.com/b', date: 'Mon, 30 Nov 2026 21:10:00 GMT' },
      { title: 'No date', link: 'https://www.cnbc.com/c', date: 'soon' },
      { title: 'No link', link: '', date: 'Mon, 30 Nov 2026 21:10:00 GMT' },
    ]));
    expect(items.map((i) => i.title)).toEqual(['Stocks rise']);
    expect(items[0].published.toISOString()).toBe('2026-11-30T21:10:00.000Z');
  });

  it('Google 뉴스: 제목 끝 " - 매체" 를 떼고 실제 매체를 source 로', () => {
    const xml = '<rss><channel><item><title>Wall Street ends up, led by Alphabet - Reuters</title>'
      + '<link>https://news.google.com/rss/articles/abc?oc=5</link><pubDate>Mon, 30 Nov 2026 23:51:41 GMT</pubDate>'
      + '<source url="https://www.reuters.com">Reuters</source></item></channel></rss>';
    expect(parseRss(xml)[0]).toMatchObject({
      title: 'Wall Street ends up, led by Alphabet', source: { name: 'Reuters', url: 'https://www.reuters.com' },
    });
  });

  it('Google 뉴스 검색 주소: GDELT 검색어 + 기간', () => {
    const u = decodeURIComponent(googleNewsUrl(2));
    expect(u).toContain('"wall street" OR nasdaq');
    expect(u).toContain(' when:2d');
    expect(u).not.toContain('sourcelang');
  });
});

describe('RSS 기사 모으기', () => {
  const feeds: RssFeed[] = [
    { name: 'A', site: 'https://a.com/', url: 'https://a.com/rss', limit: 3 },
    { name: 'B', site: 'https://b.com/', url: 'https://b.com/rss', limit: 3 },
  ];
  const at = (h: number) => new Date(now.getTime() - h * 3600_000).toUTCString();

  it('최근 days 일 기사만, 언론사 순서대로 차례로, 같은 제목은 하나만, 언론사별 limit', async () => {
    const f = vi.fn(async (url: string) => url.startsWith('https://a.com')
      ? xmlRes(rss([
        { title: 'A1', link: 'https://www.a.com/1', date: at(1) },
        { title: 'Same story', link: 'https://www.a.com/2', date: at(2) },
        { title: 'A3', link: 'https://www.a.com/3', date: at(3) },
        { title: 'A4', link: 'https://www.a.com/4', date: at(4) },
        { title: 'Old', link: 'https://www.a.com/old', date: at(30) },
      ]))
      : xmlRes(rss([
        { title: 'B1', link: 'https://b.com/1', date: at(1) },
        { title: 'same story', link: 'https://b.com/2', date: at(2) },
      ])));
    const out = await fetchRssHeadlines(1, now, f as unknown as typeof fetch, feeds);
    expect(out.headlines.map((h) => h.title)).toEqual(['A1', 'Same story', 'A3', 'B1']);
    expect(out.headlines[0]).toMatchObject({ url: 'https://www.a.com/1', domain: 'a.com', seenDate: '20261130T210000Z' });
    expect(out.used.map((u) => u.name)).toEqual(['A', 'B']);
  });

  it('검색 RSS(ranked)는 받은 순서 그대로, 나머지는 최신순', async () => {
    const ranked: RssFeed[] = [{ ...feeds[0], ranked: true }, feeds[1]];
    const f = vi.fn(async (url: string) => url.startsWith('https://a.com')
      ? xmlRes(rss([
        { title: 'Wall Street ends higher', link: 'https://a.com/1', date: at(5) },
        { title: 'Newest but unrelated', link: 'https://a.com/2', date: at(1) },
      ]))
      : xmlRes(rss([
        { title: 'B old', link: 'https://b.com/1', date: at(5) },
        { title: 'B new', link: 'https://b.com/2', date: at(1) },
      ])));
    const out = await fetchRssHeadlines(1, now, f as unknown as typeof fetch, ranked);
    expect(out.headlines.map((h) => h.title)).toEqual(['Wall Street ends higher', 'Newest but unrelated', 'B new', 'B old']);
  });

  it('한 곳이 실패해도 나머지는 씀', async () => {
    quiet();
    const f = vi.fn(async (url: string) => url.startsWith('https://a.com')
      ? xmlRes('Forbidden', 403)
      : xmlRes(rss([{ title: 'B1', link: 'https://b.com/1', date: at(1) }])));
    const out = await fetchRssHeadlines(1, now, f as unknown as typeof fetch, feeds);
    expect(out.headlines.map((h) => h.title)).toEqual(['B1']);
    expect(rssCredit(out.used)).toEqual({ name: 'B', url: 'https://b.com/' });
  });

  it('기본 RSS 목록: 같은 곳(CNBC 두 개)은 출처에 한 번만, 최대 RSS_LIMIT 개', async () => {
    const many = (host: string) => rss(Array.from({ length: 30 }, (_, i) =>
      ({ title: `${host} ${i}`, link: `https://${host}/${i}`, date: at(i / 2) })));
    const f = vi.fn(async (url: string) => xmlRes(many(new URL(url).hostname + new URL(url).pathname)));
    const out = await fetchRssHeadlines(1, now, f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(RSS_FEEDS.length);
    expect(out.headlines.length).toBe(RSS_LIMIT);
    expect(rssCredit(out.used)).toEqual({ name: 'Google News · CNBC · CoinDesk · MarketWatch', url: 'https://news.google.com/' });
  });
});

describe('뉴스 받기(RSS 먼저, 부족하면 GDELT)', () => {
  const at = (h: number) => new Date(now.getTime() - h * 3600_000).toUTCString();
  const gdelt = { articles: [{ url: 'https://g.com/1', title: 'Wall Street slips', domain: 'g.com' }] };

  it('RSS 기사가 충분하면 GDELT 를 부르지 않음', async () => {
    quiet();
    const f = vi.fn(async (url: string) => url.includes('gdeltproject')
      ? new Response(JSON.stringify(gdelt))
      : xmlRes(rss([1, 2, 3].map((i) => ({ title: `${url} ${i}`, link: `${url}/${i}`, date: at(i) })))));
    const news = await fetchNews(1, now, f as unknown as typeof fetch, noWait, { indicators: true });
    expect(news.headlines.length).toBeGreaterThanOrEqual(5);
    expect(news.credit?.name).toBe('Google News · CNBC · CoinDesk · MarketWatch');
    expect(f.mock.calls.some((c) => String(c[0]).includes('gdeltproject'))).toBe(false);
  });

  it('RSS 가 모두 실패하면 GDELT(출처 GDELT)', async () => {
    quiet();
    const f = vi.fn(async (url: string) => url.includes('gdeltproject')
      ? new Response(JSON.stringify(gdelt))
      : xmlRes('gone', 404));
    const news = await fetchNews(1, now, f as unknown as typeof fetch, noWait);
    expect(news.headlines.map((h) => h.title)).toEqual(['Wall Street slips']);
    expect(news.credit).toEqual({ name: 'GDELT Project', url: 'https://www.gdeltproject.org/' });
  });

  it('둘 다 실패하면 기사 없음, 출처 없음', async () => {
    quiet();
    const f = vi.fn(async () => new Response('busy', { status: 429 }));
    expect(await fetchNews(1, now, f as unknown as typeof fetch, noWait)).toEqual({ headlines: [], credit: null });
  });
});
