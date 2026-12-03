// AI 어제 이슈 3단계 ⓐ: 전날 미국 시장 반응(지수·금리)을 모은다.
// 형 기준(11-20) 1순위 "시장 반응"의 재료: S&P500·나스닥·VIX·미국 10년물 금리(+ 비트코인은 yesterday.ts, 원/달러는 환율 캐시).
// - 미국 10년물: 미 재무부 Daily Par Yield Curve XML 피드(키 없음).
// - S&P500·나스닥·VIX: FRED(미국 세인트루이스 연준) API, 무료 키 필요(FRED_API_KEY). 키가 없으면 건너뛴다.
//   지수 시리즈는 제공사 저작권이 있어 비상업·교육용으로만 쓴다(출시 계획 없음, 형 11-20).
// 각 출처에서 값이 있는 가장 최근 두 날을 비교한다. 날짜가 요약할 미국장과 맞는지는 issueJob 이 splitByDate 로 거른다.
// (FRED 는 하루쯤 늦게 올라와 한국 7시에는 전날 종가가 아직 없는 날이 많다. 2026-11-24: 11/23 월 요약에 11/20 금 숫자가 들어감.)

export interface MarketMove {
  /// 'SP500' | 'NASDAQ' | 'VIX' | 'US10Y'
  id: string;
  /// 화면·AI 입력용 이름.
  name: string;
  /// 값의 날짜(미국 기준), YYYY-MM-DD.
  date: string;
  close: number;
  /// 직전 값이 있는 날짜, YYYY-MM-DD.
  prevDate: string;
  prevClose: number;
  /// close - prevClose (소수 둘째 자리). 금리는 %p(0.03 = 3bp).
  change: number;
  /// 전일 대비 등락률(%, 소수 둘째 자리). 금리는 null(금리는 %p 로 본다).
  changePct: number | null;
}

interface Point {
  date: string;
  value: number;
}

/// FRED 에서 받을 지수. id 는 우리 이름, series 는 FRED 시리즈 번호.
export const FRED_SERIES = [
  { id: 'SP500', series: 'SP500', name: 'S&P500' },
  { id: 'NASDAQ', series: 'NASDAQCOM', name: '나스닥' },
  { id: 'VIX', series: 'VIXCLS', name: 'VIX(공포지수)' },
] as const;

const round2 = (n: number) => Math.round(n * 100) / 100;

/// 날짜 오름차순 값 목록에서 마지막 두 개로 등락을 만든다. 두 개가 안 되면 null.
export function toMove(id: string, name: string, points: Point[], isRate = false): MarketMove | null {
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length < 2) return null;
  const prev = sorted[sorted.length - 2];
  const last = sorted[sorted.length - 1];
  return {
    id, name,
    date: last.date, close: last.value,
    prevDate: prev.date, prevClose: prev.value,
    change: round2(last.value - prev.value),
    changePct: isRate || prev.value === 0 ? null : round2(((last.value - prev.value) / prev.value) * 100),
  };
}

/// 요약할 미국장 날짜(day)의 숫자(fresh)와 그 밖의 날짜 숫자(stale)로 나눈다.
/// stale 을 AI 에 주면 지난 장의 등락을 그날 일로 쓰므로 버린다.
export function splitByDate(moves: MarketMove[], day: string): { fresh: MarketMove[]; stale: MarketMove[] } {
  return {
    fresh: moves.filter((m) => m.date === day),
    stale: moves.filter((m) => m.date !== day),
  };
}

/// FRED 관측값 응답에서 값이 있는 날만 꺼낸다(휴장일 등 값이 없으면 ".").
export function parseFredObservations(body: unknown): Point[] {
  const obs = (body as { observations?: { date?: string; value?: string }[] })?.observations ?? [];
  const out: Point[] = [];
  for (const o of obs) {
    const v = Number(o.value);
    if (o.date && o.value !== '.' && Number.isFinite(v)) out.push({ date: o.date, value: v });
  }
  return out;
}

/// 미 재무부 금리 XML 에서 날짜별 10년물 금리(%)를 꺼낸다. 날짜 오름차순.
/// 지금 쓰는 yield.xml(<G_NEW_DATE>, NEW_DATE 12-01-2026)과 예전 피드(<m:properties>, d:NEW_DATE 2026-12-01T..)를 모두 읽는다.
export function parseTreasury10y(xml: string): Point[] {
  const out: Point[] = [];
  for (const block of xml.split(/<m:properties>|<G_NEW_DATE>/).slice(1)) {
    const iso = /<d:NEW_DATE[^>]*>(\d{4}-\d{2}-\d{2})/.exec(block)?.[1];
    const us = /<NEW_DATE>(\d{2})-(\d{2})-(\d{4})</.exec(block);
    const date = iso ?? (us ? `${us[3]}-${us[1]}-${us[2]}` : undefined);
    const raw = /<(?:d:)?BC_10YEAR[^>]*>([^<]+)</.exec(block)?.[1];
    const v = Number(raw);
    if (date && raw && Number.isFinite(v)) out.push({ date, value: v });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/// FRED 그래프 CSV(키 필요 없음, "DATE,DGS10" 다음 "2026-12-01,5.06", 값이 없는 날은 ".")에서 날짜별 값.
export function parseFredCsv(csv: string): Point[] {
  const out: Point[] = [];
  for (const line of csv.trim().split('\n').slice(1)) {
    const [date, raw] = line.trim().split(',');
    const v = Number(raw);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') && raw !== '.' && Number.isFinite(v)) out.push({ date, value: v });
  }
  return out;
}

/// 미 재무부 이번 달 10년물(국채 수익률 곡선). 예전 주소(pages/xml?data=daily_treasury_yield_curve...)는
/// 2026-12-02 부터 404 라서 이 파일로 바꿨다. 미국 장 마감 직후(한국 아침 6시쯤) 그날 값이 올라와 7시에 쓸 수 있다.
/// User-Agent 가 없으면 404 를 준다(2026-12-03 Cloudflare 에서 확인).
export const TREASURY_YIELD_URL = 'https://home.treasury.gov/sites/default/files/interest-rates/yield.xml';
/// 월초라 이번 달 값이 1개뿐일 때 전날 값을 채우는 곳. FRED DGS10(재무부 자료를 옮긴 것, 하루 늦음), 키 필요 없음.
const fredDgs10Url = (from: string) => `https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10&cosd=${from}`;
const HEADERS = { 'User-Agent': 'MarketPeek-server/1.0', Accept: 'application/xml, text/xml, text/csv, */*' };

/// 미국 10년물 금리 등락. 이번 달 값이 2개보다 적으면(월초) FRED DGS10 에서 그 전 날 값을 채운다.
export async function fetchTreasury10y(now: Date, fetchFn: typeof fetch = fetch): Promise<MarketMove | null> {
  const res = await fetchFn(TREASURY_YIELD_URL, { headers: HEADERS });
  if (!res.ok) throw new Error(`treasury ${res.status}`);
  let points = parseTreasury10y(await res.text());
  if (points.length < 2) {
    const from = new Date(now.getTime() - 20 * 86_400_000).toISOString().slice(0, 10);
    const r = await fetchFn(fredDgs10Url(from), { headers: HEADERS });
    if (!r.ok) throw new Error(`fred DGS10 csv ${r.status}`);
    const first = points[0]?.date ?? '9999-12-31';
    points = [...parseFredCsv(await r.text()).filter((p) => p.date < first), ...points];
  }
  return toMove('US10Y', '미국 10년물 금리', points, true);
}

/// FRED 시리즈 하나의 등락. 최근 10개(값 없는 날 포함)만 받는다.
export async function fetchFredMove(
  id: string, series: string, name: string, apiKey: string, fetchFn: typeof fetch = fetch,
): Promise<MarketMove | null> {
  const url = 'https://api.stlouisfed.org/fred/series/observations'
    + `?series_id=${series}&api_key=${encodeURIComponent(apiKey)}&file_type=json&sort_order=desc&limit=10`;
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`fred ${series} ${res.status}`);
  return toMove(id, name, parseFredObservations(await res.json()));
}

/// 전날 시장 반응 전체. 실패한 것은 빠지고 이유는 로그에만 남긴다(키 값은 로그에 쓰지 않음).
export async function fetchMarketMoves(
  fredApiKey: string | undefined, now: Date, fetchFn: typeof fetch = fetch,
): Promise<MarketMove[]> {
  const jobs: Promise<MarketMove | null>[] = [];
  if (fredApiKey) {
    for (const s of FRED_SERIES) jobs.push(fetchFredMove(s.id, s.series, s.name, fredApiKey, fetchFn));
  } else {
    console.warn('FRED_API_KEY 없음: S&P500·나스닥·VIX 건너뜀');
  }
  jobs.push(fetchTreasury10y(now, fetchFn));
  const out: MarketMove[] = [];
  for (const r of await Promise.allSettled(jobs)) {
    if (r.status === 'fulfilled' && r.value) out.push(r.value);
    else if (r.status === 'rejected') console.warn(`market move failed: ${String(r.reason)}`);
  }
  return out;
}
