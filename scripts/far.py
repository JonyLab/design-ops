#!/usr/bin/env python3
"""远期需求判断：设计离开工还远的，PRD 再改不逐次重审，开工前 5 个工作日自动重审一次。

用法：
  far.py <work_item_id> [--today YYYY-MM-DD]
  far.py --all [--today YYYY-MM-DD]

输出 JSON（--all 时是 {id: 结果}）：
  {"far_now": bool,         # 现在算不算远期：设计开始在 10 个工作日以后，或点过「往后排」
   "wake_due": bool,        # 到了开工前重审的日子（设计开始前 5 个工作日或更晚）
   "design_start": "YYYY-MM-DD" | null,
   "wake_on": "YYYY-MM-DD" | null,
   "workdays_left": int | null,
   "basis": "往后排" | "UI/UX 设计排期" | "最早截止" | "开工日倒推" | "已在出稿" | "没有日期"}

设计开始日按优先级取：往后排的预估开始 → Meegle「UI/UX 设计」排期开始 → 预审算出的最早截止（P0 清零）
→ 开工日往前 10 个工作日。都没有时不算远期。已经出过稿的需求不算远期。
工作日 = 周一到周五，去掉看板上记的请假日（bot-state.json 的 leaves）。
"""
import datetime as dt
import json
import os
import sys

DATA = os.path.expanduser("~/Library/Application Support/prd-review-shadow")
FAR_WD = 10   # 设计开始在这么多个工作日以后，算远期
WAKE_WD = 5   # 设计开始前这么多个工作日，自动重审一次


def load(name, default):
    try:
        with open(os.path.join(DATA, name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def leave_days(bot):
    out = set()
    for l in bot.get("leaves") or []:
        d, end = dt.date.fromisoformat(l["start"]), dt.date.fromisoformat(l["end"])
        while d <= end:
            out.add(d)
            d += dt.timedelta(days=1)
    return out


def is_wd(d, leaves):
    return d.weekday() < 5 and d not in leaves


def wd_between(a, b, leaves):
    """a 之后、b 当天为止的工作日数；b 在 a 之前为负"""
    sign, (lo, hi) = (1, (a, b)) if b >= a else (-1, (b, a))
    n, d = 0, lo
    while d < hi:
        d += dt.timedelta(days=1)
        n += is_wd(d, leaves)
    return sign * n


def wd_shift(d, n, leaves):
    step = 1 if n >= 0 else -1
    for _ in range(abs(n)):
        d += dt.timedelta(days=step)
        while not is_wd(d, leaves):
            d += dt.timedelta(days=step)
    return d


def drafted(wid):
    root = os.path.join(DATA, "draft-results")
    try:
        return any(n.startswith(f"{wid}-") and "test" not in n for n in os.listdir(root))
    except OSError:
        return False


def judge(wid, it, bot, today):
    leaves = leave_days(bot)
    sc = it.get("schedule") or {}
    pp = it.get("postponed") or (bot.get("postpones") or {}).get(wid)
    start, basis = None, "没有日期"
    if drafted(wid) and not pp:
        basis = "已在出稿"
    elif pp and pp.get("start"):
        start, basis = pp["start"], "往后排"
    elif (sc.get("my") or {}).get("start"):
        start, basis = sc["my"]["start"], "UI/UX 设计排期"
    elif any(d.get("date") for d in sc.get("deadlines") or []):
        start, basis = min(d["date"] for d in sc["deadlines"] if d.get("date")), "最早截止"
    elif sc.get("dev_start"):
        start = wd_shift(dt.date.fromisoformat(sc["dev_start"]), -FAR_WD, leaves).isoformat()
        basis = "开工日倒推"
    if not start:
        return {"far_now": False, "wake_due": False, "design_start": None, "wake_on": None, "workdays_left": None, "basis": basis}
    s = dt.date.fromisoformat(start)
    left = wd_between(today, s, leaves)
    wake_on = wd_shift(s, -WAKE_WD, leaves)
    return {
        "far_now": bool(pp) or left > FAR_WD,
        "wake_due": today >= wake_on,
        "design_start": start,
        "wake_on": wake_on.isoformat(),
        "workdays_left": left,
        "basis": basis,
    }


def main(argv):
    today = dt.date.today()
    if "--today" in argv:
        i = argv.index("--today")
        today = dt.date.fromisoformat(argv[i + 1])
        argv = argv[:i] + argv[i + 2:]
    if not argv:
        sys.exit(__doc__)
    items = (load("state.json", {}).get("items") or {})
    bot = load("bot-state.json", {})
    if argv[0] == "--all":
        out = {k: judge(k, v, bot, today) for k, v in items.items() if isinstance(v, dict)}
    else:
        wid = argv[0]
        out = judge(wid, items.get(wid) or {}, bot, today)
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv[1:])
