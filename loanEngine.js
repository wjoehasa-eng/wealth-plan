/*
 * loanEngine.js — 입주자금 대출(이자후불제) 핵심 계산 엔진 v2 (2026-12-30 이식)
 * - 일할 계산 기준: actual / 365
 * - 적용 구조: 매월 1일경(익영업일) 시행사 정기이자 대납(후불), 월중 중도상환 시 경과이자 본인 직접 납부
 * - 개인정보 없음: 기본값은 금리 이력·중도금 일정 같은 공개 계약 조건만 담는다(실제 잔액·상환 기록은 앱 저장소/시트에만).
 * - 브라우저에서는 window.LoanEngine, Node(CommonJS)에서는 require('./loanEngine.js') 로 쓴다.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LoanEngine = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
'use strict';
/**
 * 입주자금 대출(이자후불제) 핵심 계산 엔진 v2
 * - 일할 계산 기준: actual / 365
 * - 적용 구조: 매월 1일경(익영업일) 시행사 정기이자 대납(후불), 월중 중도상환 시 경과이자 본인 직접 납부
 */

const DAY_MS = 24 * 60 * 60 * 1000;

// 한국 주요 공휴일(매월 1일과 겹칠 수 있는 날 중심, 필요 시 연도별 추가)
const DEFAULT_KR_HOLIDAYS = new Set([
  "2026-01-01", "2026-03-01", "2026-03-02",
  "2027-01-01", "2027-03-01",
  "2028-01-01", "2028-03-01",
]);

// 기본 금리 이력 (실측·역산 확정분)
const DEFAULT_RATE_HISTORY = [
  { effectiveDate: "2025-12-22", rate: 3.91, memo: "최초 실행 (1기)" },
  { effectiveDate: "2026-06-22", rate: 4.00, memo: "6개월 변동 (2기)" },
  { effectiveDate: "2026-12-22", rate: 4.84, memo: "6개월 변동 (3기, NH앱 실측)" },
];

// 기본 중도금 대출 실행 일정 (자납 6차·잔금 제외)
const DEFAULT_LOAN_DRAWS = [
  { date: "2025-12-22", amount: 340600000, label: "중도금 1차" },
  { date: "2026-10-21", amount: 170300000, label: "중도금 2차" },
  { date: "2027-05-21", amount: 170300000, label: "중도금 3차 (예정)" },
  { date: "2027-09-21", amount: 170300000, label: "중도금 4차 (예정)" },
  { date: "2028-01-21", amount: 170300000, label: "중도금 5차 (예정)" },
];

/* ---------------------- 날짜 유틸리티 (UTC 기준, 타임존 오차 방지) ---------------------- */

function parseDate(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatDate(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDays(dateStr, days) {
  const dt = parseDate(dateStr);
  dt.setUTCDate(dt.getUTCDate() + days);
  return formatDate(dt);
}

function diffDays(startStr, endStr) {
  return Math.round((parseDate(endStr) - parseDate(startStr)) / DAY_MS);
}

function isWeekendOrHoliday(dateStr, holidays = DEFAULT_KR_HOLIDAYS) {
  const dow = parseDate(dateStr).getUTCDay(); // 0=일, 6=토
  return dow === 0 || dow === 6 || holidays.has(dateStr);
}

/**
 * 해당 연·월의 정기 이자납입일(매월 1일, 주말·공휴일이면 익영업일) 계산
 */
function getMonthlyBillingDate(year, month, holidays = DEFAULT_KR_HOLIDAYS) {
  let d = `${year}-${String(month).padStart(2, "0")}-01`;
  while (isWeekendOrHoliday(d, holidays)) {
    d = addDays(d, 1);
  }
  return d;
}

/* ---------------------- 1. 기간별 금리 조회 ---------------------- */

function getRateOnDate(dateStr, rateHistory = DEFAULT_RATE_HISTORY) {
  const sorted = [...rateHistory].sort((a, b) =>
    a.effectiveDate.localeCompare(b.effectiveDate)
  );
  let activeRate = sorted[0]?.rate ?? 0;
  for (const item of sorted) {
    if (item.effectiveDate <= dateStr) {
      activeRate = item.rate;
    } else {
      break;
    }
  }
  return activeRate;
}

/* ---------------------- 2. 월중 상환 시 기산일 자동 추정 & 금리 역산 ---------------------- */

/**
 * 기본 기산일 계산:
 * - 같은 달에 직전 중도상환이 있었다면 직전 상환일
 * - 그 달 첫 상환이라면 해당 월의 정기 이자일(매월 1일 익영업일)
 */
function getDefaultBillingStartDate(payDateStr, prevPayDateStr = null, holidays = DEFAULT_KR_HOLIDAYS) {
  const [y, m] = payDateStr.split("-").map(Number);
  if (prevPayDateStr && prevPayDateStr.slice(0, 7) === payDateStr.slice(0, 7)) {
    return prevPayDateStr;
  }
  return getMonthlyBillingDate(y, m, holidays);
}

/**
 * 매달 중도상환 기록 입력 시 현재 적용금리 자동 추정 및 변동 감지
 * @param {object} params
 * @param {string} params.payDate            상환일 (YYYY-MM-DD)
 * @param {string|null} params.prevPayDate   직전 상환일 (YYYY-MM-DD | null)
 * @param {number} params.prevBalance        상환 직전 대출잔액 (원)
 * @param {number} params.interestPaid       본인 통장 출금 이자 (원)
 * @param {number} [params.billingOffsetDays=0] 기산일 미세조정 (-1, 0, +1 등)
 * @param {number|null} [params.expectedRate=null] 현재 설정된 기준금리(%)
 */
function estimateImpliedRate({
  payDate,
  prevPayDate = null,
  prevBalance,
  interestPaid,
  billingOffsetDays = 0,
  expectedRate = null,
  holidays = DEFAULT_KR_HOLIDAYS,
}) {
  const baseStart = getDefaultBillingStartDate(payDate, prevPayDate, holidays);
  const billingStart = addDays(baseStart, billingOffsetDays);
  const elapsedDays = diffDays(billingStart, payDate);

  if (elapsedDays <= 0 || prevBalance <= 0) {
    return {
      billingStart,
      elapsedDays,
      impliedRate: null,
      rateChanged: false,
      message: "기산일 또는 잔액을 확인해 주세요.",
    };
  }

  const rawRate = (interestPaid / prevBalance) * (365 / elapsedDays) * 100;
  const impliedRate = Math.round(rawRate * 100) / 100; // 소수점 둘째 자리

  // 1일 오차로 인한 착시인지, 실제 금리 변동인지 판단
  const diffFromExpected = expectedRate != null ? Math.abs(impliedRate - expectedRate) : 0;
  const rateChanged = expectedRate != null && diffFromExpected >= 0.05;

  return {
    billingStart,
    elapsedDays,
    impliedRate,
    expectedRate,
    diffFromExpected: Math.round(diffFromExpected * 100) / 100,
    rateChanged,
    message: rateChanged
      ? `추정 금리(${impliedRate}%)가 기존(${expectedRate}%)과 다릅니다. 기산일(±1일) 조정 또는 NH농협 앱 금리 변동을 확인하세요.`
      : `기존 금리(${expectedRate ?? impliedRate}%)와 일치합니다.`,
  };
}

/* ---------------------- 3. 과거 확정 이자 분리 (직접 납부 vs 후불 누적) ---------------------- */

/**
 * 최초 실행일부터 마지막 상환일(또는 기준일)까지 일할 원장으로 정확한 이자 분리 계산
 * @param {object} params
 * @param {string} params.startDate          최초 대출 실행일 ("2025-12-22")
 * @param {string} params.endDate            정산 기준일 (보통 마지막 상환일 "2026-12-18")
 * @param {Array<{date:string, amount:number}>} params.draws       실행된 중도금 대출 목록
 * @param {Array<{date:string, principal:number, interest:number}>} params.payments 실제 상환 기록
 * @param {Array<{effectiveDate:string, rate:number}>} params.rateHistory 금리 이력
 */
function calculateHistoricalAccrual({
  startDate,
  endDate,
  draws = DEFAULT_LOAN_DRAWS,
  payments = [],
  rateHistory = DEFAULT_RATE_HISTORY,
}) {
  // 날짜별 잔액 증감 맵 구성
  const drawMap = new Map();
  for (const d of draws) {
    if (d.date >= startDate && d.date <= endDate) {
      drawMap.set(d.date, (drawMap.get(d.date) || 0) + d.amount);
    }
  }

  const payMap = new Map();
  let totalDirectInterest = 0;
  let totalPrincipalPaid = 0;

  for (const p of payments) {
    if (p.date >= startDate && p.date <= endDate) {
      payMap.set(p.date, (payMap.get(p.date) || 0) + p.principal);
      totalDirectInterest += p.interest;
      totalPrincipalPaid += p.principal;
    }
  }

  let curDate = startDate;
  let curBalance = 0;
  let totalTrueAccrued = 0;
  const monthlyBreakdown = new Map(); // YYYY-MM -> { accrued, directPaid, endBalance }

  while (curDate < endDate) {
    // 당일 중도금 실행 합산 및 원금 상환 차감
    if (drawMap.has(curDate)) curBalance += drawMap.get(curDate);
    if (payMap.has(curDate)) curBalance = Math.max(0, curBalance - payMap.get(curDate));

    const rate = getRateOnDate(curDate, rateHistory);
    const dailyInt = (curBalance * (rate / 100)) / 365;
    totalTrueAccrued += dailyInt;

    const ym = curDate.slice(0, 7);
    if (!monthlyBreakdown.has(ym)) {
      monthlyBreakdown.set(ym, { month: ym, accrued: 0, directPaid: 0, rate });
    }
    const mb = monthlyBreakdown.get(ym);
    mb.accrued += dailyInt;
    mb.rate = rate;

    curDate = addDays(curDate, 1);
  }

  // 마지막 날(endDate) 원금 반영 (잔액 정합성 확인용)
  if (drawMap.has(endDate)) curBalance += drawMap.get(endDate);
  if (payMap.has(endDate)) curBalance = Math.max(0, curBalance - payMap.get(endDate));

  // 월별 직접 납입이자 매핑
  for (const p of payments) {
    if (p.date >= startDate && p.date <= endDate) {
      const ym = p.date.slice(0, 7);
      if (!monthlyBreakdown.has(ym)) {
        monthlyBreakdown.set(ym, { month: ym, accrued: 0, directPaid: 0, rate: getRateOnDate(p.date, rateHistory) });
      }
      monthlyBreakdown.get(ym).directPaid += p.interest;
    }
  }

  const roundedTrueAccrued = Math.round(totalTrueAccrued);
  const confirmedDeferredInterest = Math.max(0, roundedTrueAccrued - totalDirectInterest);

  const monthlyList = Array.from(monthlyBreakdown.values()).map((m) => ({
    month: m.month,
    rate: m.rate,
    totalAccrued: Math.round(m.accrued),
    directPaid: Math.round(m.directPaid),
    deferredEstimated: Math.round(m.accrued - m.directPaid),
  }));

  return {
    period: { startDate, endDate, days: diffDays(startDate, endDate) },
    endingBalance: curBalance,
    totalPrincipalPaid,
    totalTrueAccrued: roundedTrueAccrued,
    totalDirectInterest,
    confirmedDeferredInterest, // 입주 시 정산해야 할 확정 누적 후불이자
    monthlyList,
  };
}

/* ---------------------- 4. 미래 입주일까지 후불이자 예측 & 전세금 조기회수 시뮬레이션 ---------------------- */

/**
 * 기준일 이후 입주일(2028-09-01)까지 예상 총이자(직접 + 후불) 시뮬레이션
 */
function simulateFutureToMoveIn({
  startDate,                  // 마지막 상환일 ("2026-12-18")
  startBalance,               // 현재 잔액 (437,000,000)
  moveInDate = "2028-09-01",  // 입주 목표일
  futureDraws = DEFAULT_LOAN_DRAWS,
  rateHistory = DEFAULT_RATE_HISTORY,
  monthlyPrepay = 5000000,    // 매월 중도상환 원금
  prepayDayOfMonth = 15,      // 매월 중도상환 예정일 (예: 15일)
  extraPrepayments = [],      // 예: [{ date: "2027-09-01", amount: 550000000, label: "전세금 회수" }]
  holidays = DEFAULT_KR_HOLIDAYS,
}) {
  const drawMap = new Map();
  for (const d of futureDraws) {
    if (d.date > startDate && d.date < moveInDate) {
      drawMap.set(d.date, (drawMap.get(d.date) || 0) + d.amount);
    }
  }

  const extraMap = new Map();
  for (const e of extraPrepayments) {
    if (e.date >= startDate && e.date < moveInDate) {
      extraMap.set(e.date, (extraMap.get(e.date) || 0) + e.amount);
    }
  }

  let curDate = startDate;
  let curBalance = startBalance;
  let accruedSinceLastReset = 0; // 직전 정산일(정기이자일 또는 상환일) 이후 누적 이자
  let projectedDirectInterest = 0;
  let projectedDeferredInterest = 0;

  while (curDate < moveInDate) {
    const [y, m, d] = curDate.split("-").map(Number);

    // 1) 당일 중도금 추가 실행 반영
    if (drawMap.has(curDate)) {
      curBalance += drawMap.get(curDate);
    }

    // 2) 일할 이자 발생
    const rate = getRateOnDate(curDate, rateHistory);
    const dailyInt = (curBalance * (rate / 100)) / 365;
    accruedSinceLastReset += dailyInt;

    const nextDate = addDays(curDate, 1);
    const [ny, nm, nd] = nextDate.split("-").map(Number);

    // 3) 다음 날이 정기 이자일(매월 1일 익영업일)이면 -> 지금까지 쌓인 이자는 시행사 대납(후불)으로 확정
    const billingDate = getMonthlyBillingDate(ny, nm, holidays);
    if (nextDate === billingDate) {
      projectedDeferredInterest += accruedSinceLastReset;
      accruedSinceLastReset = 0;
    }

    // 4) 다음 날이 정기 중도상환일 또는 목돈(전세금) 상환일이면 -> 경과이자는 본인 직접 납부 + 원금 차감
    const isRegularPrepayDay = nd === prepayDayOfMonth && monthlyPrepay > 0;
    const extraAmt = extraMap.get(nextDate) || 0;

    if ((isRegularPrepayDay || extraAmt > 0) && curBalance > 0) {
      projectedDirectInterest += accruedSinceLastReset;
      accruedSinceLastReset = 0;

      const totalPay = (isRegularPrepayDay ? monthlyPrepay : 0) + extraAmt;
      curBalance = Math.max(0, curBalance - totalPay);
    }

    curDate = nextDate;
  }

  // 입주 당일 남은 미정산 경과이자는 입주 정산(후불)에 합산
  projectedDeferredInterest += accruedSinceLastReset;

  return {
    moveInDate,
    endingLoanBalance: Math.round(curBalance),
    projectedDirectInterest: Math.round(projectedDirectInterest),
    projectedDeferredInterest: Math.round(projectedDeferredInterest),
    projectedTotalInterest: Math.round(projectedDirectInterest + projectedDeferredInterest),
  };
}

/**
 * 전세금 조기 회수 + 임시 월세 이사 전략 손익분기 비교
 */
function compareJeonseRecallStrategy({
  baseParams,             // simulateFutureToMoveIn에 넣을 기본 파라미터
  recallDate,             // 전세금 회수 및 중도상환일 (예: "2027-09-01")
  jeonseAmount = 600000000,
  tempDeposit = 50000000, // 임시 월세 보증금
  tempMonthlyCost = 1500000, // 월세 + 관리비
  oneTimeMovingCost = 3000000, // 이사비 + 복비 등 일회성 비용
}) {
  const baseline = simulateFutureToMoveIn(baseParams);

  const usableCash = Math.max(0, jeonseAmount - tempDeposit);
  const withRecall = simulateFutureToMoveIn({
    ...baseParams,
    extraPrepayments: [
      ...(baseParams.extraPrepayments || []),
      { date: recallDate, amount: usableCash, label: "전세금 조기회수 상환" },
    ],
  });

  const monthsInTempRent = diffDays(recallDate, baseParams.moveInDate) / 30.4375;
  const totalTempHousingCost = Math.round(tempMonthlyCost * monthsInTempRent + oneTimeMovingCost);
  const totalInterestSaved = baseline.projectedTotalInterest - withRecall.projectedTotalInterest;
  const netBenefit = totalInterestSaved - totalTempHousingCost;

  // 손익분기 월세(관리비 포함): 순이익이 0이 되는 월 최대 지출액
  const breakevenMonthlyCost =
    monthsInTempRent > 0
      ? Math.floor((totalInterestSaved - oneTimeMovingCost) / monthsInTempRent)
      : 0;

  return {
    recallDate,
    monthsInTempRent: Math.round(monthsInTempRent * 10) / 10,
    usableCashForPrepay: usableCash,
    baselineTotalInterest: baseline.projectedTotalInterest,
    withRecallTotalInterest: withRecall.projectedTotalInterest,
    totalInterestSaved,       // 절감되는 총이자 (직접 + 후불)
    totalTempHousingCost,     // 임시 월세 + 이사비 총액
    netBenefit,               // (+)면 이사 유리, (-)면 유지 유리
    breakevenMonthlyCost,     // 이 금액 이하의 월세+관리비라면 이사 유리
  };
}

/* ---------------------- 5. 전세금 조기 회수 + 임시 월세 손익분기 간편 비교 (v5.1.0) ---------------------- */

/**
 * 전세금 조기 회수 + 임시 월세 손익분기 계산기 (간편 비교)
 * - 회수한 전세금 중 임시 보증금을 뺀 금액을 즉시 상환한다고 보고,
 *   매달 아끼는 이자(상환액 × 금리 ÷ 12)에서 이사비·복비를 거주 기간으로 나눈 월 비용을 뺀 금액을
 *   '손익분기 월세(이하이면 이득)'로 본다.
 * @param {object} params
 * @param {number} params.currentRate       앱에서 추산/적용 중인 현재 대출금리 (%, 예: 4.84)
 * @param {number} [params.jeonseAmount]    회수할 전세금 (원, 기본 6억)
 * @param {number} [params.tempDeposit]     임시 월세 보증금 (원, 기본 5천만)
 * @param {number} [params.stayMonths]      임시 거주 기간 (개월, 기본 12)
 * @param {number} [params.movingCost]      추가 이사비 (원, 기본 200만)
 * @param {number} [params.brokerageFee]    중개수수료/복비 (원, 기본 200만)
 * @param {number} [params.targetMonthlyRent] 비교해볼 실제 매물 월세+관리비 (원, 선택)
 */
function calcJeonseSwitchBreakeven({
  currentRate,
  jeonseAmount = 600000000,
  tempDeposit = 50000000,
  stayMonths = 12,
  movingCost = 2000000,
  brokerageFee = 2000000,
  targetMonthlyRent = 0,
}) {
  const usableCash = Math.max(0, jeonseAmount - tempDeposit);
  const monthlyInterestSaved = (usableCash * (currentRate / 100)) / 12;
  const totalInterestSaved = monthlyInterestSaved * stayMonths;

  const totalOneTimeCost = movingCost + brokerageFee;
  const monthlyFixedCost = stayMonths > 0 ? totalOneTimeCost / stayMonths : totalOneTimeCost;

  // 이 금액 이하의 월세라면 이사비·복비를 빼고도 이득
  const breakevenMonthlyRent = Math.max(0, Math.floor(monthlyInterestSaved - monthlyFixedCost));

  // 실제 매물 월세를 입력했을 때의 총 순이익 / 월 순이익
  const totalRentPaid = targetMonthlyRent * stayMonths;
  const netBenefitTotal = Math.round(totalInterestSaved - totalOneTimeCost - totalRentPaid);
  const netBenefitMonthly = stayMonths > 0 ? Math.round(netBenefitTotal / stayMonths) : 0;

  return {
    currentRate,
    usableCash,
    monthlyInterestSaved: Math.round(monthlyInterestSaved),
    totalInterestSaved: Math.round(totalInterestSaved),
    totalOneTimeCost,
    monthlyFixedCost: Math.round(monthlyFixedCost),
    breakevenMonthlyRent,
    targetMonthlyRent,
    netBenefitTotal,
    netBenefitMonthly,
    isProfitable: targetMonthlyRent > 0 ? netBenefitTotal >= 0 : null,
  };
}

/**
 * 보증금 구간별 손익분기 월세 비교표 생성
 */
function buildBreakevenMatrix({
  currentRate,
  jeonseAmount = 600000000,
  stayMonths = 12,
  movingCost = 2000000,
  brokerageFee = 2000000,
  deposits = [30000000, 50000000, 100000000, 150000000],
}) {
  return deposits.map((tempDeposit) =>
    calcJeonseSwitchBreakeven({
      currentRate,
      jeonseAmount,
      tempDeposit,
      stayMonths,
      movingCost,
      brokerageFee,
    })
  );
}

  return {
    DAY_MS: DAY_MS,
    DEFAULT_KR_HOLIDAYS: DEFAULT_KR_HOLIDAYS,
    DEFAULT_RATE_HISTORY: DEFAULT_RATE_HISTORY,
    DEFAULT_LOAN_DRAWS: DEFAULT_LOAN_DRAWS,
    parseDate: parseDate,
    formatDate: formatDate,
    addDays: addDays,
    diffDays: diffDays,
    isWeekendOrHoliday: isWeekendOrHoliday,
    getMonthlyBillingDate: getMonthlyBillingDate,
    getRateOnDate: getRateOnDate,
    getDefaultBillingStartDate: getDefaultBillingStartDate,
    estimateImpliedRate: estimateImpliedRate,
    calculateHistoricalAccrual: calculateHistoricalAccrual,
    simulateFutureToMoveIn: simulateFutureToMoveIn,
    compareJeonseRecallStrategy: compareJeonseRecallStrategy,
    calcJeonseSwitchBreakeven: calcJeonseSwitchBreakeven,
    buildBreakevenMatrix: buildBreakevenMatrix
  };
}));
