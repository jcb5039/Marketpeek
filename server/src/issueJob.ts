// AI 어제 이슈 3단계 ⓒ: 매일 한국 7시(cron "0 22 * * *", UTC)에 한 번 이슈를 만들어 KV('issue')에 저장한다.
// 순서: 오늘 계획(issueSchedule) → 재료(시장 숫자·코인·환율) + 뉴스 제목(RSS, 부족하면 GDELT) → AI 요약 → 검사 → 저장.
// AI 가 실패하거나 검사에서 떨어지면 숫자만 저장한다. 휴장·주말에 큰 일이 없으면 직전 요약을 유지한다.
// 7시에는 FRED 지수(S&P500·나스닥)가 아직 안 올라온 날이 많아서, 매시 환율 작업 때 새 지수가 올라왔는지 보고
// 올라왔으면 그날 요약을 다시 만든다(runIssueRefresh, 2026-12-02).
import type { Env } from './index';
import { collectYesterday } from './index';
import type { Issue, PriorIssue } from './issue';
import { ISSUE_MODELS, aiText, buildMessages, isBigCryptoMove, numbersOnly, parseAiAnswer, type AiIssue } from './issueAi';
import { kstDay, planIssue } from './issueSchedule';
import { dropUngrounded } from './issueCheck';
import { fetchMarketMoves, splitByDate } from './markets';
import { fetchNews, type Headline } from './news';

export const ISSUE_KEY = 'issue';
export const ISSUE_CRON = '0 22 * * *';

/// Workers AI 바인딩 중 쓰는 부분만(테스트에서 바꿔 끼우기 쉽게).
export interface AiRunner {
  run(model: string, inputs: {
    messages: { role: string; content: string }[];
    max_tokens?: number;
    chat_template_kwargs?: { enable_thinking?: boolean };
  }): Promise<unknown>;
}

export interface IssueJobDeps {
  fetchFn?: typeof fetch;
  ai?: AiRunner;
  /// 테스트용: GDELT 429 재시도·두 번째 검색 전 대기.
  wait?: (ms: number) => Promise<unknown>;
  /// 지수가 늦게 올라와 같은 날 다시 만드는 경우. 새 요약이 숫자만이고 이미 뉴스 요약이 있으면 뉴스 요약을 지킨다.
  refresh?: boolean;
}

/// 다시 만들 이유가 되는 지수. VIX 는 혼자로는 요약을 바꿀 만큼 중요하지 않아 뺐다.
const REFRESH_INDEXES = ['SP500', 'NASDAQ'];

/// 매시 환율 작업 뒤에 부른다. 오늘 7시에 만든 장날 요약에 없던 지수(S&P500·나스닥)가 이제 FRED 에
/// 올라와 있으면 요약을 다시 만든다. 다시 만들 일이 없으면 null(FRED 만 부르고 KV 는 쓰지 않는다).
export async function runIssueRefresh(env: Env, now: Date, deps: IssueJobDeps = {}): Promise<Issue | null> {
  if (!env.FRED_API_KEY) return null;
  const plan = planIssue(now);
  if (plan.mode !== 'session') return null;
  const prev = await env.QUOTES.get<Issue>(ISSUE_KEY, 'json');
  // 오늘 7시 작업이 이 장날 요약을 만든 뒤에만(7시 전이나 7시 작업이 실패한 날은 건드리지 않는다).
  if (!prev || prev.sample || prev.date !== plan.lastSessionDate) return null;
  if (kstDay(new Date(prev.generatedAt)) !== plan.kstDate) return null;
  const used = new Set(prev.markets ?? []);
  if (REFRESH_INDEXES.every((id) => used.has(id) || prev.refreshTried?.includes(id))) return null;
  const moves = await fetchMarketMoves(env.FRED_API_KEY, now, deps.fetchFn ?? fetch);
  const { fresh } = splitByDate(moves, plan.lastSessionDate);
  const added = fresh.filter((m) => REFRESH_INDEXES.includes(m.id) && !used.has(m.id) && !prev.refreshTried?.includes(m.id));
  if (added.length === 0) return null;
  console.log(`새 지수 올라옴: ${added.map((m) => `${m.id} ${m.date}`).join(', ')} → 요약 다시 만듦`);
  return runIssueJob(env, now, { ...deps, refresh: true });
}

export async function runIssueJob(env: Env, now: Date, deps: IssueJobDeps = {}): Promise<Issue | null> {
  const fetchFn = deps.fetchFn ?? fetch;
  const ai = deps.ai ?? (env.AI as unknown as AiRunner | undefined);
  const plan = planIssue(now);
  if (!plan.holidaysKnown) console.warn(`미국 휴장일 목록에 ${plan.usDate.slice(0, 4)}년이 없음(issueSchedule.ts)`);

  const [collected, news, prev] = await Promise.all([
    collectYesterday(env, now, fetchFn),
    // 경제지표를 보는 날(화~금 미국장)에는 GDELT 로 넘어갈 때 지표 기사를 따로 더 받는다.
    fetchNews(plan.mode === 'weekend' ? 2 : 1, now, fetchFn, deps.wait, { indicators: plan.checkSurprise }),
    env.QUOTES.get<Issue>(ISSUE_KEY, 'json'),
  ]);
  const { headlines } = news;
  // 요약할 미국장과 날짜가 다른 시장 숫자(FRED 가 아직 안 올린 날의 지난 값)는 뺀다.
  const { fresh, stale } = splitByDate(collected.markets, plan.lastSessionDate);
  if (stale.length) {
    console.warn(`요약 날짜(${plan.lastSessionDate})와 다른 시장 숫자 뺌: ${stale.map((m) => `${m.id} ${m.date}`).join(', ')}`);
  }
  const data = { ...collected, markets: fresh };
  const prior = priorOf(prev, plan.kstDate);
  // 장이 열린 날과 코인이 크게 오르내린 날은 직전 요약을 유지하지 않는다.
  const allowKeep = plan.mode !== 'session' && !isBigCryptoMove(data);

  let result: AiIssue | null = null;
  let basis: Issue['basis'] = 'numbers';
  if (ai) {
    try {
      const out = await runFirstWorking(ai, modelsFor(env), buildMessages(plan, data, headlines, prior));
      const { answer, reason } = parseAiAnswer(aiText(out), allowKeep);
      if (answer?.keep) {
        if (prev && !prev.sample) {
          // 유지해도 확인 시각은 남겨서 오늘 작업이 돌았는지 알 수 있게 한다.
          const kept: Issue = { ...prev, label: plan.fallbackLabel, basis: 'kept', checkedAt: now.toISOString() };
          await env.QUOTES.put(ISSUE_KEY, JSON.stringify(kept));
          return kept;
        }
        // 유지할 직전 요약이 없으면 숫자로 넘어간다.
      } else if (answer) {
        const { issue: grounded, dropped } = dropUngrounded(answer, headlines, data.markets);
        for (const d of dropped) console.warn(`근거 없는 원인이라 뺌(${d.words.join(', ')}): ${d.item.text}`);
        if (grounded) {
          result = grounded;
          basis = headlines.length ? 'news' : 'numbers';
        }
      } else {
        // 원인을 보려고 앞부분만 남긴다(입력·키는 남기지 않음).
        console.warn(`AI 답 버림: ${reason} | ${JSON.stringify(out).slice(0, 400)}`);
      }
    } catch (e) {
      console.warn(`AI 실패: ${String(e)}`);
    }
  } else {
    console.warn('AI 바인딩 없음: 숫자만 저장');
  }

  result ??= numbersOnly(data);
  if (!result) return null;

  const markets = data.markets.map((m) => m.id);
  if (deps.refresh && basis === 'numbers' && prev?.basis === 'news') {
    // 다시 만들었는데 뉴스를 못 받았거나 AI 답이 떨어졌으면 7시 뉴스 요약을 그대로 둔다.
    // 같은 지수로 매시 다시 시도하지 않게 시도한 지수만 적어 둔다.
    const tried = [...new Set([...(prev.refreshTried ?? []), ...markets])];
    const keptPrev: Issue = { ...prev, checkedAt: now.toISOString(), refreshTried: tried };
    await env.QUOTES.put(ISSUE_KEY, JSON.stringify(keptPrev));
    console.warn('다시 만든 요약이 숫자만이라 7시 뉴스 요약을 유지');
    return keptPrev;
  }

  const issue: Issue = {
    text: result.items[0].text,
    shortText: result.headline,
    generatedAt: now.toISOString(),
    checkedAt: now.toISOString(),
    date: plan.lastSessionDate,
    sample: false,
    label: plan.mode === 'session' || basis !== 'numbers' ? plan.label : plan.fallbackLabel,
    items: result.items,
    basis,
    markets,
    ...(basis === 'news' ? { credit: news.credit ?? undefined, sources: topSources(headlines) } : {}),
    ...(prior ? { prior } : {}),
  };
  await env.QUOTES.put(ISSUE_KEY, JSON.stringify(issue));
  return issue;
}

/// AI 에게 "이미 알린 일"로 줄 직전 요약. 저장된 요약이 오늘(한국 날짜) 이전에 만든 것이면 그것,
/// 오늘 이미 만든 것(같은 날 다시 만들기)이면 그 요약이 이어 가던 prior. 예시 문장이면 없음.
export function priorOf(prev: Issue | null, kstToday: string): PriorIssue | undefined {
  if (!prev || prev.sample) return undefined;
  if (kstDay(new Date(prev.generatedAt)) < kstToday) {
    return { date: prev.date, label: prev.label, text: prev.text, shortText: prev.shortText };
  }
  return prev.prior;
}

/// 맨 앞에 env.ISSUE_MODEL 을 두고 기본 목록을 잇는다(중복 제거).
export function modelsFor(env: Env): string[] {
  return [...new Set([env.ISSUE_MODEL, ...ISSUE_MODELS].filter((m): m is string => !!m))];
}

/// 모델을 차례로 시도해 처음 성공한 응답을 돌려준다. 모두 실패하면 마지막 오류를 던진다.
async function runFirstWorking(ai: AiRunner, models: string[], messages: { role: string; content: string }[]) {
  let last: unknown;
  for (const m of models) {
    try {
      // Gemma 4 등은 '생각'이 기본으로 켜져 있어 토큰을 다 쓰고 답(content)이 비기도 한다 → 끈다.
      // 그래도 생각하는 모델이 답을 끝낼 수 있게 넉넉히(하루 1번이라 뉴런 부담 작음).
      return await ai.run(m, { messages, max_tokens: 2500, chat_template_kwargs: { enable_thinking: false } });
    } catch (e) {
      console.warn(`AI 모델 ${m} 실패: ${String(e)}`);
      last = e;
    }
  }
  throw last;
}

function topSources(h: Headline[]): Issue['sources'] {
  return h.slice(0, 5).map(({ title, url, domain }) => ({ title, url, domain }));
}
