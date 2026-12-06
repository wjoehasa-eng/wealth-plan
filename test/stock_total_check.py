"""주식 탭 '평가금 / 목표 수익' 분리 검증 — 로컬 서버 + Playwright/Chromium (390×844)
    python3 work/_audit/wealth-plan/test/stock_total_check.py
    스크린샷: downloads/wealth-plan/stock-*.png

  확인하는 것
   ① 주식 탭 ①칸(평가금)에 도미노 총액을 넣어도 ②칸(목표 추가 수익)이 조용히 지워지지 않는다
      (예전에는 저장하면 목표 수익 = 입력값 − 평가금 으로 덮어써졌다)
   ② ①칸은 평가금만 보여 준다(평가금+목표수익 합계가 아니라)
   ③ 설정 모달에서 '기본 값 저장'을 눌러도 목표 수익이 유지된다
   ④ 종목 목록을 쓰는 경우 ①칸은 종목 합계로 자동(읽기 전용), KPI 총합 = 평가금 + 목표 수익
   ⑤ 값 저장 → 새로고침 후에도 그대로
"""
import asyncio, threading, functools, re, json, sys
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from playwright.async_api import async_playwright

ROOT = "/workspace/work/_audit/wealth-plan"
PORT = 8817
OUT = "/workspace/downloads/wealth-plan"
KEY = "wealthplan.state.v1"

fails = []


def check(label, ok, got=None):
    print(("  OK  " if ok else "  FAIL") + " " + label + ("" if got is None else "  → " + str(got)))
    if not ok:
        fails.append(label)


class Q(SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


def serve():
    h = functools.partial(Q, directory=ROOT)
    threading.Thread(target=lambda: ThreadingHTTPServer(("127.0.0.1", PORT), h).serve_forever(), daemon=True).start()


def money(txt):
    """화면 표기('3,800만원', '1억 2,300만 4,500원', '52,000원')를 원 단위 숫자로."""
    t = (txt or "").replace(" ", "")
    m = re.search(r"(-?[\d,.]+)억(?:([\d,]+)만)?(?:([\d,]+)원)?", t)
    if m:
        v = float(m.group(1).replace(",", "")) * 1e8
        if m.group(2): v += int(m.group(2).replace(",", "")) * 1e4
        if m.group(3): v += int(m.group(3).replace(",", ""))
        return int(round(v))
    m = re.search(r"(-?[\d,]+)만(?:([\d,]+)원)?", t)
    if m:
        v = int(m.group(1).replace(",", "")) * 1e4
        if m.group(2): v += int(m.group(2).replace(",", ""))
        return v
    m = re.search(r"(-?[\d,]+)원", t)
    return int(m.group(1).replace(",", "")) if m else None


def state(stock_value=0, target_profit=0, profit_sim=None, stocks=None):
    return {
        "v": 1,
        "settings": {
            "goalAmount": 700000000, "moveInDate": "2028-09-01", "expectedDeposit": 150000000,
            "loanBalance": 0, "newLoanAtMoveIn": 0, "acquisitionTax": 0, "deferredInterest": 0,
            "stockValue": stock_value, "stockTargetProfit": target_profit, "stockProfitSim": profit_sim,
            "monthlyInvest": 3000000, "monthlyInvestSim": None, "additionalLoanSim": 0,
        },
        "loans": [], "schedule": [], "monthly": [], "stocks": stocks or [], "extraLoans": [],
        "meta": {"demo": False, "updatedAt": "2026-12-01T00:00:00.000Z"},
    }


async def open_with(pg, base, st):
    # 새로고침 때 다시 심지 않도록 sessionStorage로 한 번만 심는다
    await pg.add_init_script(
        "try{if(!sessionStorage.getItem('__seeded')){localStorage.setItem(%s, %s);sessionStorage.setItem('__seeded','1');}}catch(e){}"
        % (json.dumps(KEY), json.dumps(json.dumps(st))))
    await pg.goto(base, wait_until="load")
    await pg.wait_for_timeout(800)


async def tab(pg, name):
    await pg.click('.tabbar .tab[data-tab="%s"]' % name)
    await pg.wait_for_timeout(350)


async def kpi(pg, title):
    el = pg.locator(".kpi", has_text=title).first
    return (await el.inner_text()).replace("\n", " ")


async def main():
    serve()
    base = f"http://127.0.0.1:{PORT}/index.html"
    async with async_playwright() as p:
        b = await p.chromium.launch()
        ctx = await b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                  color_scheme="light", locale="ko-KR")
        pg = await ctx.new_page()
        errs = []
        pg.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
        pg.on("console", lambda m: errs.append("console: " + m.text) if m.type == "error" else None)

        # ① 기존 시트 데이터(목표 수익 800만) + 평가금 3,000만 입력
        print("\n[①] 목표 수익 800만 원이 있는 상태에서 ①평가금 3,000만 원 저장")
        await open_with(pg, base, state(stock_value=0, target_profit=8000000))
        await tab(pg, "stocks")
        check("①칸은 평가금(0원)만 보여 줌", (await pg.input_value("#stAssetValue")).replace(",", "") == "",
              await pg.input_value("#stAssetValue"))
        check("②칸은 목표 수익 800만", (await pg.input_value("#stAssetProfit")).replace(",", "") == "8000000",
              await pg.input_value("#stAssetProfit"))
        await pg.fill("#stAssetValue", "30000000")
        await pg.click("#btnSaveStockTotal"); await pg.wait_for_timeout(500)
        v1 = (await pg.input_value("#stAssetValue")).replace(",", "")
        v2 = (await pg.input_value("#stAssetProfit")).replace(",", "")
        check("저장 후 ① = 30,000,000 (합계가 아니라 평가금)", v1 == "30000000", v1)
        check("저장 후 ② = 8,000,000 (목표 수익 유지)", v2 == "8000000", v2)
        total = await kpi(pg, "주식 자산")
        check("KPI 주식 자산 38,000,000원", money(total) == 38000000, total)
        await pg.screenshot(path=f"{OUT}/stock-01-two-fields.png")

        # ⑤ 새로고침 후 유지
        print("\n[⑤] 새로고침 후에도 그대로")
        await pg.reload(wait_until="load"); await pg.wait_for_timeout(800)
        await tab(pg, "stocks")
        v1 = (await pg.input_value("#stAssetValue")).replace(",", "")
        v2 = (await pg.input_value("#stAssetProfit")).replace(",", "")
        check("새로고침 후 ① 30,000,000", v1 == "30000000", v1)
        check("새로고침 후 ② 8,000,000", v2 == "8000000", v2)
        await tab(pg, "summary")
        sim = await pg.inner_text("#simProfitOut")
        check("요약 시뮬 '주식 자산' 38,000,000원", money(sim) == 38000000, sim)
        await pg.screenshot(path=f"{OUT}/stock-02-summary.png")

        # ③ 설정 모달 저장이 목표 수익을 지우지 않는다
        print("\n[③] 설정 '기본 값 저장'이 목표 수익을 덮어쓰지 않음")
        await pg.click("#btnSettings"); await pg.wait_for_timeout(400)
        cv = (await pg.input_value("#cfStockValue")).replace(",", "")
        cp = (await pg.input_value("#cfStockProfit")).replace(",", "")
        check("설정 ①평가금 30,000,000", cv == "30000000", cv)
        check("설정 ②목표 수익 8,000,000", cp == "8000000", cp)
        await pg.screenshot(path=f"{OUT}/stock-03-settings.png")
        await pg.click("#btnSaveSettings"); await pg.wait_for_timeout(600)
        await pg.click("#btnCloseSettings"); await pg.wait_for_timeout(500)
        await tab(pg, "stocks")
        v2 = (await pg.input_value("#stAssetProfit")).replace(",", "")
        check("설정 저장 후에도 목표 수익 8,000,000", v2 == "8000000", v2)
        total = await kpi(pg, "주식 자산")
        check("설정 저장 후 KPI 38,000,000원", money(total) == 38000000, total)

        # ④ 종목 목록을 쓰는 경우
        print("\n[④] 종목을 넣으면 ①칸은 종목 합계(읽기 전용)")
        await pg.click("#btnAddStock"); await pg.wait_for_timeout(250)
        await pg.fill("#stName", "배당 ETF"); await pg.fill("#stQty", "10")
        await pg.fill("#stAvg", "2000000"); await pg.fill("#stCur", "2000000")
        await pg.click("#stSave"); await pg.wait_for_timeout(500)
        v1 = (await pg.input_value("#stAssetValue")).replace(",", "")
        ro = await pg.get_attribute("#stAssetValue", "readonly")
        check("①칸 = 종목 합계 20,000,000", v1 == "20000000", v1)
        check("①칸 읽기 전용", ro is not None, ro)
        v2 = (await pg.input_value("#stAssetProfit")).replace(",", "")
        check("②칸 목표 수익 8,000,000 유지", v2 == "8000000", v2)
        total = await kpi(pg, "주식 자산")
        check("KPI 28,000,000원 (20,000,000 + 8,000,000)", money(total) == 28000000, total)
        await pg.screenshot(path=f"{OUT}/stock-04-holdings.png")

        # ② 목표 수익을 직접 고치면 KPI·시뮬이 함께 바뀐다
        print("\n[②] ②칸에서 목표 수익을 바꾸면 KPI·시뮬이 함께 바뀜")
        await pg.fill("#stAssetProfit", "2000000")
        await pg.click("#btnSaveStockTotal"); await pg.wait_for_timeout(500)
        total = await kpi(pg, "주식 자산")
        check("KPI 22,000,000원", money(total) == 22000000, total)
        await tab(pg, "summary")
        sim = await pg.inner_text("#simProfitOut")
        check("시뮬 주식 자산 22,000,000원", money(sim) == 22000000, sim)

        print("\n콘솔 에러:", errs if errs else "없음")
        check("콘솔 에러 0", len(errs) == 0, errs[:3])
        await b.close()

    print("\n결과:", "전부 통과" if not fails else ("실패 %d건 — %s" % (len(fails), fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
