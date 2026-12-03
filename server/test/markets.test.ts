// 전날 미국 시장 반응(FRED 지수, 미 재무부 10년물) 수집 테스트. 실제 외부 API는 부르지 않는다.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchMarketMoves, fetchTreasury10y, parseFredCsv, parseFredObservations, parseTreasury10y, splitByDate, toMove,
  TREASURY_YIELD_URL,
} from '../src/markets';

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/// 미 재무부 yield.xml 과 같은 모양(필요한 부분만). 날짜는 MM-DD-YYYY.
function treasuryXml(rows: [string, string][]): string {
  const days = rows.map(([date, y10]) => {
    const [y, m, d] = date.split('-');
    return `<G_NEW_DATE><BID_CURVE_DATE>X</BID_CURVE_DATE><LIST_G_BC_CAT><G_BC_CAT><BC_2YEAR>4.84</BC_2YEAR>`
      + `<BC_10YEAR>${y10}</BC_10YEAR><BC_20YEAR>5.46</BC_20YEAR></G_BC_CAT></LIST_G_BC_CAT><NEW_DATE>${m}-${d}-${y}</NEW_DATE></G_NEW_DATE>`;
  });
  return `<QR_BC_CM><LIST_G_WEEK_OF_MONTH><G_WEEK_OF_MONTH><LIST_G_NEW_DATE>${days.join('')}</LIST_G_NEW_DATE></G_WEEK_OF_MONTH></LIST_G_WEEK_OF_MONTH></QR_BC_CM>`;
}



const fred = (pairs: [string, string][]) =>
  jsonRes({ observations: pairs.map(([date, value]) => ({ date, value })) });

afterEach(() => vi.restoreAllMocks());

describe('toMove: 마지막 두 값으로 등락', () => {
  it('지수는 등락과 등락률(%)', () => {
    expect(toMove('SP500', 'S&P500', [
      { date: '2026-11-18', value: 6000 },
      { date: '2026-11-19', value: 6090 },
    ])).toEqual({
      id: 'SP500', name: 'S&P500', date: '2026-11-19', close: 6090,
      prevDate: '2026-11-18', prevClose: 6000, change: 90, changePct: 1.5,
    });
  });

  it('금리는 %p 차이만, 등락률은 null', () => {
    const m = toMove('US10Y', '미국 10년물 금리', [
      { date: '2026-11-19', value: 5.04 },
      { date: '2026-11-18', value: 5.07 },
    ], true);
    expect(m).toMatchObject({ date: '2026-11-19', close: 5.04, change: -0.03, changePct: null });
  });

  it('값이 두 개보다 적으면 null', () => {
    expect(toMove('VIX', 'VIX', [{ date: '2026-11-19', value: 20 }])).toBeNull();
  });
});

describe('응답 해석', () => {
  it('FRED: 값이 없는 날(".")은 뺀다', () => {
    const body = { observations: [
      { date: '2026-11-19', value: '6090.5' },
      { date: '2026-11-18', value: '.' },
      { date: '2026-11-17', value: '6000' },
    ] };
    expect(parseFredObservations(body)).toEqual([
      { date: '2026-11-19', value: 6090.5 },
      { date: '2026-11-17', value: 6000 },
    ]);
    expect(parseFredObservations({})).toEqual([]);
  });

  it('미 재무부 XML: 날짜와 10년물만 꺼내 날짜 순으로', () => {
    const xml = treasuryXml([['2026-11-19', '5.04'], ['2026-11-17', '5.10'], ['2026-11-18', '5.07']]);
    expect(parseTreasury10y(xml)).toEqual([
      { date: '2026-11-17', value: 5.1 },
      { date: '2026-11-18', value: 5.07 },
      { date: '2026-11-19', value: 5.04 },
    ]);
  });

  it('예전 재무부 피드 모양도 읽는다', () => {
    const old = '<m:properties><d:NEW_DATE m:type="Edm.DateTime">2026-11-19T00:00:00</d:NEW_DATE><d:BC_10YEAR m:type="Edm.Double">5.04</d:BC_10YEAR></m:properties>';
    expect(parseTreasury10y(old)).toEqual([{ date: '2026-11-19', value: 5.04 }]);
  });

  it('FRED CSV: 값이 없는 날(.)은 뺀다', () => {
    expect(parseFredCsv('observation_date,DGS10\n2026-11-27,4.94\n2026-11-28,.\n2026-11-30,4.93\n')).toEqual([
      { date: '2026-11-27', value: 4.94 },
      { date: '2026-11-30', value: 4.93 },
    ]);
  });
});

describe('fetchTreasury10y', () => {
  it('yield.xml 의 마지막 두 날 비교, User-Agent 를 붙여 부른다', async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(treasuryXml([['2026-12-01', '5.06'], ['2026-12-02', '5.07']])));
    const m = await fetchTreasury10y(new Date('2026-12-02T22:00:00Z'), f as unknown as typeof fetch);
    expect(m).toMatchObject({ date: '2026-12-02', prevDate: '2026-12-01', change: 0.01 });
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe(TREASURY_YIELD_URL);
    expect((f.mock.calls[0][1]?.headers as Record<string, string>)['User-Agent']).toBeTruthy();
  });

  it('월초라 이번 달 값이 1개면 FRED DGS10 CSV 에서 전날 값을 채운다', async () => {
    const f = vi.fn(async (url: string) => new Response(url === TREASURY_YIELD_URL
      ? treasuryXml([['2026-12-01', '5.06']])
      : 'observation_date,DGS10\n2026-11-27,4.94\n2026-11-30,4.93\n2026-12-01,5.06\n'));
    const m = await fetchTreasury10y(new Date('2026-12-01T22:00:00Z'), f as unknown as typeof fetch);
    expect(m).toMatchObject({ date: '2026-12-01', prevDate: '2026-11-30', change: 0.13 });
    expect(String(f.mock.calls[1][0])).toContain('fredgraph.csv?id=DGS10&cosd=2026-11-11');
  });

  it('재무부가 404 면 오류(로그만 남고 금리는 빠진다)', async () => {
    const f = vi.fn(async () => new Response('Not Found', { status: 404 }));
    await expect(fetchTreasury10y(new Date('2026-12-02T22:00:00Z'), f as unknown as typeof fetch)).rejects.toThrow('treasury 404');
  });
});

describe('fetchMarketMoves', () => {
  const now = new Date('2026-11-19T22:00:00Z');
  const route = vi.fn(async (url: string) => {
    if (url.includes('home.treasury.gov')) return new Response(treasuryXml([['2026-11-18', '5.07'], ['2026-11-19', '5.04']]));
    const series = new URL(url).searchParams.get('series_id');
    if (series === 'SP500') return fred([['2026-11-19', '6090'], ['2026-11-18', '6000']]);
    if (series === 'NASDAQCOM') return fred([['2026-11-19', '19800'], ['2026-11-18', '20000']]);
    if (series === 'VIXCLS') return jsonRes({ error_message: 'Bad Request' }, 400);
    return jsonRes({}, 404);
  });

  it('키가 있으면 FRED 지수 + 10년물, 실패한 것(VIX)은 빼고 키는 로그에 남기지 않는다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await fetchMarketMoves('secret-key', now, route as unknown as typeof fetch);
    expect(out.map((m) => [m.id, m.changePct])).toEqual([['SP500', 1.5], ['NASDAQ', -1], ['US10Y', null]]);
    expect(route.mock.calls.some(([u]) => String(u).includes('api_key=secret-key'))).toBe(true);
    expect(warn.mock.calls.flat().join(' ')).toContain('VIXCLS 400');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('secret-key');
  });

  it('키가 없으면 FRED 는 부르지 않고 10년물만', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    route.mockClear();
    const out = await fetchMarketMoves(undefined, now, route as unknown as typeof fetch);
    expect(out.map((m) => m.id)).toEqual(['US10Y']);
    expect(route.mock.calls.every(([u]) => String(u).includes('home.treasury.gov'))).toBe(true);
  });
});

describe('splitByDate: 요약할 날짜와 다른 숫자 거르기', () => {
  it('FRED 가 아직 안 올린 날(지난 값)은 stale 로', () => {
    const sp = toMove('SP500', 'S&P500', [{ date: '2026-11-19', value: 7175.83 }, { date: '2026-11-20', value: 6910.39 }])!;
    const nq = toMove('NASDAQ', '나스닥', [{ date: '2026-11-18', value: 24429.88 }, { date: '2026-11-19', value: 23879.2 }])!;
    const y10 = toMove('US10Y', '미국 10년물 금리', [{ date: '2026-11-20', value: 4.1 }, { date: '2026-11-23', value: 4.05 }], true)!;
    const { fresh, stale } = splitByDate([sp, nq, y10], '2026-11-23');
    expect(fresh.map((m) => m.id)).toEqual(['US10Y']);
    expect(stale.map((m) => m.id)).toEqual(['SP500', 'NASDAQ']);
  });
});
