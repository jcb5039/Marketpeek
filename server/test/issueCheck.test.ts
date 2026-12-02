// 근거 없는 원인 걸러 내기(issueCheck)와 늦게 올라온 지수로 다시 만들기(runIssueRefresh).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/index';
import type { AiIssue } from '../src/issueAi';
import { causePart, dropUngrounded, ungroundedCauses } from '../src/issueCheck';
import { ISSUE_KEY, runIssueRefresh, type AiRunner } from '../src/issueJob';
import type { MarketMove } from '../src/markets';

afterEach(() => vi.restoreAllMocks());
const quiet = () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
};
const h = (title: string) => ({ title, url: 'https://n.com/' + title.length, domain: 'n.com', seenDate: '20261201T220000Z' });
// 2026-12-02 GDELT 실험에서 받은 기사 제목들(달러 이야기 없음).
const stockNews = [
  h('Nvidia and other AI stocks recover more of their losses as Wall Street winning streak hits'),
  h('Dow Adds 112, Nasdaq Rallies 321, S&P 500 Rises 59'),
  h('Asian shares trade mixed after technology stocks led gains on Wall Street'),
];
const us10y: MarketMove = {
  id: 'US10Y', name: '미국 10년물 금리', date: '2026-12-01', close: 4.9, prevDate: '2026-11-30', prevClose: 4.95, change: -0.05, changePct: null,
};

describe('원인 확인', () => {
  it('원인 표시 앞부분을 원인으로 본다, 원인이 없는 문장은 null', () => {
    expect(causePart('달러 약세 흐름의 영향으로 원/달러 환율이 0.55% 하락한 것으로 보임')).not.toBeNull();
    expect(causePart('원/달러 환율 0.55% 하락, 뚜렷한 원인 보도 없음')).toBeNull();
  });

  it('12-02 실험: 기사에 없는 "달러 약세"는 근거 없음', () => {
    expect(ungroundedCauses('달러 약세 흐름의 영향으로 원/달러 환율이 0.55% 하락한 것으로 보임', stockNews, []))
      .toEqual(['달러 약세']);
    expect(ungroundedCauses('달러 약세 전망에 따라 원/달러 환율이 0.55% 하락한 것으로 보임', stockNews, []))
      .toEqual(['달러 약세']);
  });

  it('원인이 여러 개거나 조사가 붙어도 찾는다(12-02 2차 실험)', () => {
    const text = '연준의 금리 경로에 대한 기대감 속에 달러가 약세를 보이면서 원/달러 환율이 하락한 영향으로 풀이됨';
    expect(ungroundedCauses(text, [...stockNews, h('Fed officials signal patience on rate cuts')], [])).toEqual(['달러가 약세']);
  });

  it('원/달러 환율이라는 시장 이름만으로는 원인으로 보지 않는다', () => {
    expect(ungroundedCauses('AI 기술주 반등 영향으로 원/달러 환율 하락', stockNews, [])).toEqual([]);
  });

  it('기사에 있는 원인은 통과(대소문자 무시)', () => {
    expect(ungroundedCauses('AI 기술주 반등 영향으로 나스닥 1.3% 상승한 것으로 보임', stockNews, [])).toEqual([]);
    expect(ungroundedCauses('달러 약세 영향으로 환율 하락', [h('Dollar slips as traders bet on Fed cut')], [])).toEqual([]);
  });

  it('금리 상승·하락은 10년물 금리 숫자가 있으면 근거로 인정', () => {
    const text = '국채 금리 하락 영향으로 나스닥 상승한 것으로 보임';
    expect(ungroundedCauses(text, stockNews, [])).toEqual(['국채']);
    expect(ungroundedCauses(text, stockNews, [us10y])).toEqual([]);
  });

  it('목록에 없는 원인은 확인할 수 없어 통과, 숫자만 쓴 문장도 통과', () => {
    expect(ungroundedCauses('추수감사절 연휴 영향으로 거래가 적었던 것으로 보임', [], [])).toEqual([]);
    expect(ungroundedCauses('비트코인 0.09% 상승, 뚜렷한 원인 보도 없음', [], [])).toEqual([]);
  });

  it('근거 없는 항목만 빼고, 1위가 빠지면 headline 을 남은 1위로', () => {
    const answer: AiIssue = {
      headline: '달러 약세에 환율 하락',
      items: [
        { text: '달러 약세 흐름의 영향으로 원/달러 환율이 0.55% 하락한 것으로 보임', shortText: '달러 약세에 환율 하락' },
        { text: 'AI 기술주 반등 영향으로 나스닥 1.3% 상승한 것으로 보임', shortText: 'AI주 반등에 나스닥 상승' },
      ],
    };
    const { issue, dropped } = dropUngrounded(answer, stockNews, []);
    expect(dropped.map((d) => d.words)).toEqual([['달러 약세']]);
    expect(issue).toEqual({ headline: 'AI주 반등에 나스닥 상승', items: [answer.items[1]] });
  });

  it('모두 근거가 없으면 null(숫자만으로 넘어감)', () => {
    const answer: AiIssue = {
      headline: '달러 약세에 환율 하락',
      items: [{ text: '달러 약세 흐름의 영향으로 환율 하락한 것으로 보임', shortText: '달러 약세에 환율 하락' }],
    };
    expect(dropUngrounded(answer, stockNews, []).issue).toBeNull();
  });
});

// ---- 늦게 올라온 지수로 다시 만들기 ----

function memoryKv() {
  const store = new Map<string, string>();
  return {
    store,
    async get(k: string, type?: string) {
      const v = store.get(k);
      return v == null ? null : type === 'json' ? JSON.parse(v) : v;
    },
    async put(k: string, v: string) { store.set(k, v); },
  };
}

function env() {
  const kv = memoryKv();
  return {
    QUOTES: kv as unknown as KVNamespace, kv, FX_CODES: 'USD', ISSUE_COINS: 'BTC', EXIM_API_KEY: 'ek', FRED_API_KEY: 'fk',
  } as unknown as Env & { kv: ReturnType<typeof memoryKv> };
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/// 12/1 화 미국장. sp500Date 는 FRED 에 올라온 S&P500 마지막 날짜.
function routes(sp500Date: string, news: { title: string; url: string; domain: string }[]) {
  return vi.fn(async (url: string) => {
    if (url.includes('api.upbit.com')) {
      return jsonRes([{ candle_date_time_kst: '2026-12-01T09:00:00', trade_price: 130_000_000, change_rate: 0.0009 }]);
    }
    if (url.includes('api.stlouisfed.org')) {
      const d = url.includes('series_id=SP500') ? sp500Date : '2026-11-30';
      return jsonRes({ observations: [{ date: d, value: '7400' }, { date: '2026-11-27', value: '7300' }] });
    }
    if (url.includes('api.gdeltproject.org')) return jsonRes({ articles: news });
    return jsonRes({}, 404);
  });
}

const ai = (content: string): AiRunner & { run: ReturnType<typeof vi.fn> } =>
  ({ run: vi.fn(async () => ({ choices: [{ message: { content } }] })) });
const answer = JSON.stringify({
  keep: false, headline: 'AI주 반등에 S&P500 상승',
  items: [{ text: 'AI 기술주 반등 영향으로 S&P500이 1.4% 오른 것으로 보임', shortText: 'AI주 반등에 S&P500 상승' }],
});

describe('늦게 올라온 지수로 다시 만들기(runIssueRefresh)', () => {
  const morning = '2026-12-01T22:00:00Z'; // 한국 12/2 7시
  const noon = new Date('2026-12-02T12:00:00+09:00');
  const noWait = async () => {};
  const seven = (extra: object = {}) => JSON.stringify({
    text: '원/달러 환율 0.55% 하락, 뚜렷한 원인 보도 없음', shortText: '환율 0.55% 하락', generatedAt: morning,
    date: '2026-12-01', sample: false, label: '12/1 화 미국장', basis: 'news', markets: [], ...extra,
  });

  it('7시 요약에 없던 S&P500 이 올라오면 다시 만들고 쓴 지수를 적는다', async () => {
    quiet();
    const e = env();
    e.kv.store.set(ISSUE_KEY, seven());
    const issue = await runIssueRefresh(e, noon, { fetchFn: routes('2026-12-01', stockNews) as unknown as typeof fetch, wait: noWait, ai: ai(answer) });
    expect(issue).toMatchObject({ shortText: 'AI주 반등에 S&P500 상승', basis: 'news', markets: ['SP500'] });
    // 같은 날 다시 만들어도 7시 요약의 prior 를 이어 간다(새로 만든 7시 요약을 prior 로 쓰지 않음).
    expect(issue?.prior).toBeUndefined();
  });

  it('아직 안 올라왔으면 FRED 만 보고 그대로 둔다', async () => {
    quiet();
    const e = env();
    e.kv.store.set(ISSUE_KEY, seven());
    const f = routes('2026-11-30', stockNews);
    expect(await runIssueRefresh(e, noon, { fetchFn: f as unknown as typeof fetch, ai: ai(answer) })).toBeNull();
    expect(f.mock.calls.every(([u]) => !String(u).includes('gdelt'))).toBe(true);
    expect(JSON.parse(e.kv.store.get(ISSUE_KEY)!).generatedAt).toBe(morning);
  });

  it('이미 쓴 지수, 주말, 7시 요약이 없는 날, FRED 키가 없으면 아무것도 안 한다', async () => {
    quiet();
    const f = routes('2026-12-01', stockNews);
    const deps = { fetchFn: f as unknown as typeof fetch, ai: ai(answer) };
    const used = env();
    used.kv.store.set(ISSUE_KEY, seven({ markets: ['SP500', 'NASDAQ'] }));
    expect(await runIssueRefresh(used, noon, deps)).toBeNull();
    expect(await runIssueRefresh(env(), noon, deps)).toBeNull();
    const old = env();
    old.kv.store.set(ISSUE_KEY, seven({ generatedAt: '2026-11-30T22:00:00Z', date: '2026-11-30' }));
    expect(await runIssueRefresh(old, noon, deps)).toBeNull();
    const sun = env();
    sun.kv.store.set(ISSUE_KEY, seven());
    expect(await runIssueRefresh(sun, new Date('2026-12-06T12:00:00+09:00'), deps)).toBeNull();
    const noKey = { ...env(), FRED_API_KEY: undefined } as unknown as Env;
    expect(await runIssueRefresh(noKey, noon, deps)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it('다시 만든 요약이 숫자만이면 7시 뉴스 요약을 지키고, 그 지수로는 다시 시도하지 않는다', async () => {
    quiet();
    const e = env();
    e.kv.store.set(ISSUE_KEY, seven());
    // 뉴스가 하나도 없어 숫자만 나온다.
    const f = routes('2026-12-01', []);
    const kept = await runIssueRefresh(e, noon, { fetchFn: f as unknown as typeof fetch, wait: noWait, ai: ai(answer) });
    expect(kept).toMatchObject({ shortText: '환율 0.55% 하락', basis: 'news', refreshTried: ['SP500'] });
    expect(await runIssueRefresh(e, new Date('2026-12-02T13:00:00+09:00'), { fetchFn: f as unknown as typeof fetch, ai: ai(answer) })).toBeNull();
  });
});
