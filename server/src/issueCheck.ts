// AI 어제 이슈: AI 가 쓴 원인이 실제로 받은 뉴스 제목(또는 받은 시장 숫자)에 있는지 확인한다.
// 2026-12-02 실험: GDELT 기사 5개에 달러 이야기가 없는데도 "달러 약세 흐름의 영향으로 환율 하락"이라고
// 3번 모두 지어냈다. 지시문만으로는 막지 못해서 코드로 확인한다.
// 뉴스는 영어, 요약은 한국어라서 자주 나오는 원인 낱말을 영어 낱말 목록과 짝지어 둔다.
// 목록에 없는 원인은 확인할 수 없어 통과시키고 로그만 남긴다.
import type { AiIssue, IssueItem } from './issueAi';
import type { MarketMove } from './markets';
import type { Headline } from './news';

/// 원인을 말하는 표시. 이것이 있으면 원인을 말한 문장으로 보고 문장 전체에서 원인 낱말을 찾는다.
/// (처음에는 표시 앞부분만 봤는데 "연준 기대감 속에 달러가 약세를 보이면서 ~ 영향으로 풀이"처럼 원인이 여러 개면 놓쳤다.)
const CAUSE_MARK = /(영향|여파|풀이|기대|우려|덕분|힘입|따라|부담|때문)/;

interface CauseWord {
  /// 한국어 요약에 나오는 원인 낱말.
  ko: RegExp;
  /// 뉴스 제목(영어, 소문자)에 하나라도 있어야 하는 낱말.
  en: RegExp;
  /// 이 시장 숫자가 있으면 뉴스가 없어도 근거로 인정한다(예: 금리 상승은 10년물 금리 숫자).
  market?: string[];
}

export const CAUSE_WORDS: CauseWord[] = [
  { ko: /달러[화가는의]?\s*(약세|강세|가치)|강달러|약달러/, en: /\bdollar|greenback|\bdxy\b/ },
  { ko: /연준|파월|FOMC|기준\s*금리|금리\s*(인하|인상|동결)/i, en: /\bfed\b|federal reserve|powell|fomc|rate (cut|hike)|interest rate/ },
  { ko: /국채|채권|(?<!기준\s?)금리\s*(상승|하락|급등|급락)/, en: /yield|treasur|bond/, market: ['US10Y'] },
  { ko: /물가|인플레|CPI|PCE/i, en: /inflation|\bcpi\b|\bpce\b|prices/ },
  { ko: /고용|일자리|실업|비농업/, en: /\bjobs?\b|payroll|employment|unemployment|labor/ },
  { ko: /관세|무역/, en: /tariff|trade/ },
  { ko: /엔비디아|반도체|AI|인공지능|기술주/, en: /nvidia|chip|semiconductor|\bai\b|artificial intelligence|tech/ },
  { ko: /유가|원유|석유|OPEC/i, en: /\boil\b|crude|opec/ },
  { ko: /전쟁|공습|지정학|분쟁/, en: /\bwar\b|attack|strike|missile|conflict|geopolit/ },
  { ko: /실적/, en: /earnings|results|revenue|profit|quarter/ },
  { ko: /중국|미중/, en: /china|chinese|beijing/ },
  { ko: /일본|엔화|일본은행/, en: /japan|\byen\b|\bboj\b|bank of japan/ },
  { ko: /셧다운/, en: /shutdown/ },
  { ko: /경기\s*침체|침체\s*우려/, en: /recession/ },
  { ko: /ETF/i, en: /\betf/ },
  { ko: /안전\s*자산|위험\s*회피/, en: /haven|risk[- ]off/ },
];

/// 원인을 말한 문장이면 그 문장, 아니면 null(숫자만 쓴 문장).
export function causePart(text: string): string | null {
  return CAUSE_MARK.test(text) ? text : null;
}

/// 근거 없는 원인 낱말. 모두 근거가 있거나 원인이 없으면 빈 목록.
export function ungroundedCauses(text: string, headlines: Headline[], markets: MarketMove[]): string[] {
  const cause = causePart(text);
  if (!cause) return [];
  const news = headlines.map((h) => h.title.toLowerCase()).join('\n');
  const ids = new Set(markets.map((m) => m.id));
  const out: string[] = [];
  for (const w of CAUSE_WORDS) {
    const hit = w.ko.exec(cause);
    if (!hit) continue;
    if (w.en.test(news) || w.market?.some((id) => ids.has(id))) continue;
    out.push(hit[0]);
  }
  return out;
}

/// 근거 없는 원인을 쓴 항목을 뺀다. 1위가 빠지면 headline 을 남은 1위의 shortText 로 바꾼다.
/// 남은 항목이 없으면 null(숫자만 요약으로 넘어간다).
export function dropUngrounded(
  answer: AiIssue, headlines: Headline[], markets: MarketMove[],
): { issue: AiIssue | null; dropped: { item: IssueItem; words: string[] }[] } {
  const kept: IssueItem[] = [];
  const dropped: { item: IssueItem; words: string[] }[] = [];
  for (const item of answer.items) {
    const words = [...new Set([
      ...ungroundedCauses(item.text, headlines, markets),
      ...ungroundedCauses(item.shortText, headlines, markets),
    ])];
    if (words.length) dropped.push({ item, words });
    else kept.push(item);
  }
  if (kept.length === 0) return { issue: null, dropped };
  if (dropped.length === 0) return { issue: answer, dropped };
  // headline 이 빠진 항목의 원인을 담고 있으면 남은 1위로 바꾼다.
  const headlineBad = ungroundedCauses(answer.headline, headlines, markets).length > 0 || dropped.some((d) => d.item === answer.items[0]);
  return { issue: { headline: headlineBad ? kept[0].shortText : answer.headline, items: kept }, dropped };
}
