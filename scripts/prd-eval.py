#!/usr/bin/env python3
"""prd-review 固定考题：改预审规则后跑一遍，和标准答案比，看分档、分流、P0 有没有变。

  prd-eval.py run [--cases id1,id2] [--parallel 3]
      用当前设计系统仓库里的 prd-review 规则把考题各预审一遍，结果放 evals/prd-review/runs/<时间>/，跑完自动对比。
  prd-eval.py compare <run 目录>
      和 expected/ 里的标准答案比，生成 <run 目录>/对比.md。
  prd-eval.py accept <run 目录> [id1,id2]
      把这次的结果设成标准答案（人看过、认可之后再做）。
  prd-eval.py pending
      列出看板「复盘清单」里选进考题的纠正，按需求分组，标明要新加考题还是改标准答案。

后台的 Claude 只能读文件、往这次的 run 目录写结果：不读 Meegle、不读飞书、不联网、不发消息。
"""
import argparse
import difflib
import json
import os
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EVAL = os.path.join(ROOT, "evals", "prd-review")
DESIGN_REPO = os.path.expanduser(os.environ.get("DESIGN_REPO", "~/Projects/design-system"))
CLAUDE = os.environ.get("CLAUDE_BIN", os.path.expanduser("~/.local/bin/claude"))
CHECKS = ["U1", "U2", "U3", "R1", "R2", "R3", "R4", "F1", "F2", "F3", "C1", "C2", "C3", "C4", "L1", "L2", "L3", "V1"]
LEVELS = ["P0", "P1", "P2", "研发待定"]

PROMPT = """你在跑 prd-review 的固定考题（回归测试）。用 prd-review skill 对下面这份 PRD 做一次**设计预审**，规则以 skill 为准。

- PRD：本地文件 {prd}。这是飞书文档转成的纯文本快照，嵌入表格和图片可能缺失，缺的按 skill 规则标注。PRD 链接写「考题快照」，revision 写 {rev}。
- 跳过第 0 步（不读 Meegle）、第 2 步（不找产品自检，做完整预审）、第 8 步（「排期」一节只写「考题不算排期」）。不读飞书、不联网、不发消息。
- 全程无人值守，不要停下来问人。
- 报告按 output-template 写到 {out}.md。
- 另外写一份摘要 {out}.json，字段如下（只写 JSON，不要注释）：
  {{"prd_type": "操作型 / 混合型 / 技术方案型 三选一",
    "pages": [{{"name": "页面名", "cell": "设计不介入 / 设计轻介入 / 设计降级处理 / 设计深度介入；技术方案型的候选页面写 null"}}],
    "gaps": [{{"code": "checklist 编号，如 U1、R2；技术方案型那条「先补操作层说明」写 OPS", "level": "P0 / P1 / P2 / 研发待定", "short": "一句话"}}],
    "checks": {{"U1": "✅ / ⚠️ / ❌ / ➖", "...": "18 项都写；技术方案型不逐项检查，写空对象 {{}}"}}}}
- 除了这两个文件，不改任何文件。
"""


def load_cases(only=None):
    cases = json.load(open(os.path.join(EVAL, "cases.json")))
    if only:
        want = set(only.split(","))
        cases = [c for c in cases if c["id"] in want]
    return cases


def claude_args(prompt, run_dir):
    settings = {
        "permissions": {
            "defaultMode": "dontAsk",
            "allow": ["Read", "Glob", "Grep", "Skill", "ToolSearch", f"Edit(/{run_dir}/**)"],
            "deny": ["Bash", "WebFetch", "WebSearch", "mcp__meegle", "mcp__plugin_engineering_slack"],
        }
    }
    args = [CLAUDE, "-p", prompt, "--permission-mode", "dontAsk", "--add-dir", EVAL, "--settings", json.dumps(settings)]
    if os.environ.get("PRD_EVAL_MODEL"):
        args += ["--model", os.environ["PRD_EVAL_MODEL"]]
    return args


def run_one(case, run_dir):
    out = os.path.join(run_dir, case["id"])
    rev = case["prd"].rsplit("-r", 1)[-1].removesuffix(".txt")
    prompt = PROMPT.format(prd=os.path.join(EVAL, "prds", case["prd"]), rev=rev, out=out)
    env = {k: v for k, v in os.environ.items() if not any(s in k.upper() for s in ("SLACK", "TOKEN", "SECRET"))}
    t = time.time()
    with open(out + ".log", "w") as log:
        try:
            code = subprocess.run(claude_args(prompt, run_dir), cwd=DESIGN_REPO, stdout=log, stderr=log, env=env, timeout=40 * 60).returncode
        except subprocess.TimeoutExpired:
            code = "超时"
    ok = os.path.exists(out + ".json")
    print(f"  {case['id']} {case['name']}：{'完成' if ok else '没有结果'}（{int(time.time() - t) // 60} 分钟，退出 {code}）", flush=True)


def cmd_run(a):
    cases = load_cases(a.cases)
    run_dir = os.path.join(EVAL, "runs", datetime.now().strftime("%Y%m%d-%H%M"))
    os.makedirs(run_dir, exist_ok=True)
    print(f"跑 {len(cases)} 道考题，同时 {a.parallel} 个，结果在 {run_dir}", flush=True)
    with ThreadPoolExecutor(a.parallel) as pool:
        list(pool.map(lambda c: run_one(c, run_dir), cases))
    compare(run_dir)


# ---------- 对比 ----------

def norm(s):
    return "".join(str(s or "").split()).lower()


def match_pages(exp, got):
    """按名字配对页面：一样、互相包含，或足够像"""
    pairs, left = [], list(got)
    for e in exp:
        best, score = None, 0.0
        for g in left:
            a, b = norm(e["name"]), norm(g["name"])
            s = 1.0 if a == b or a in b or b in a else difflib.SequenceMatcher(None, a, b).ratio()
            if s > score:
                best, score = g, s
        if best and score >= 0.6:
            pairs.append((e, best))
            left.remove(best)
        else:
            pairs.append((e, None))
    return pairs, left


def level_count(r):
    return {lv: sum(1 for g in r.get("gaps", []) if g.get("level") == lv) for lv in LEVELS}


CELLS = ["设计深度介入", "设计降级处理", "设计轻介入", "设计不介入"]


def cell_count(r):
    return {c: sum(1 for p in r.get("pages", []) if p.get("cell") == c) for c in CELLS}


def diff_case(case, exp, got):
    """返回 (等级, 要点列表)。等级：一致 / 小变化 / 要看。
    同一套规则跑两次（2026-11-20 实测）：PRD 类型稳定；P0 偶尔多一条或换个编号；
    页面怎么拆、叫什么常变；逐项结论每道题差 1～4 项。所以只拿「类型、P0 条数、深度介入页数」判要看，
    页面按格子数量比，不按名字逐个比。"""
    big, small = [], []
    if exp.get("prd_type") != got.get("prd_type"):
        big.append(f"PRD 类型：{exp.get('prd_type')} → **{got.get('prd_type')}**")
    ec, gc = cell_count(exp), cell_count(got)
    if ec != gc:
        line = "分流：" + "，".join(f"{c} {ec[c]}→{gc[c]}" for c in CELLS if ec[c] != gc[c])
        names = lambda r: "、".join(f"{p['name']}（{(p.get('cell') or '').removeprefix('设计')}）" for p in r.get("pages", []))
        line += f"\n  - 原来：{names(exp)}\n  - 这次：{names(got)}"
        (big if ec["设计深度介入"] != gc["设计深度介入"] else small).append(line)
    elif len(exp.get("pages", [])) != len(got.get("pages", [])):
        small.append(f"页面数：{len(exp.get('pages', []))}→{len(got.get('pages', []))}")
    p0 = lambda r: [g for g in r.get("gaps", []) if g.get("level") == "P0"]
    ep, gp = p0(exp), p0(got)
    if sorted(g.get("code", "") for g in ep) != sorted(g.get("code", "") for g in gp):
        brief = lambda gs: "；".join(f"{g.get('code')} {g.get('short', '')}" for g in gs) or "无"
        line = f"P0 {len(ep)}→{len(gp)} 条\n  - 原来：{brief(ep)}\n  - 这次：{brief(gp)}"
        (big if len(ep) != len(gp) else small).append(line if len(ep) != len(gp) else "P0 条数没变、编号变了（多半是同一个问题归到了别的检查项）\n" + line.split("\n", 1)[1])
    ec, gc = level_count(exp), level_count(got)
    if ec != gc:
        small.append("缺口数：" + "，".join(f"{lv} {ec[lv]}→{gc[lv]}" for lv in LEVELS if ec[lv] != gc[lv]))
    ch = [f"{k} {exp['checks'].get(k)}→{got['checks'].get(k)}" for k in CHECKS if (exp.get("checks") or {}).get(k) != (got.get("checks") or {}).get(k)]
    if ch:
        small.append("逐项结论变了：" + "，".join(ch))
    return ("要看" if big else "小变化" if small else "一致"), big + small


def quality_check(md, summary):
    """和机器人私信前用的是同一套质检（bot/src/review-check.ts）"""
    if not os.path.exists(md):
        return ["没有报告"]
    try:
        out = subprocess.run(["bun", os.path.join(ROOT, "bot", "src", "review-check.ts"), md, summary], capture_output=True, text=True, timeout=60).stdout
        return json.loads(out)["problems"]
    except Exception as e:
        return [f"质检没跑起来：{e}"]


def compare(run_dir):
    rows, details = [], []
    for case in load_cases():
        gp = os.path.join(run_dir, case["id"] + ".json")
        ep = os.path.join(EVAL, "expected", case["id"] + ".json")
        if not os.path.exists(gp):
            if os.path.exists(os.path.join(run_dir, case["id"] + ".log")):
                rows.append(f"| {case['name']} | ❗ 没跑出结果 | 看 {case['id']}.log |")
            continue
        try:
            got = json.load(open(gp))
        except json.JSONDecodeError as e:
            rows.append(f"| {case['name']} | ❗ 摘要不是合法 JSON | {e} |")
            continue
        p0n = level_count(got)["P0"]
        brief = f"{got.get('prd_type')}，{len(got.get('pages', []))} 页，P0 {p0n}"
        qc = quality_check(os.path.join(run_dir, case["id"] + ".md"), gp)
        if qc:
            brief += f"，⚠️ 质检 {len(qc)} 处"
            details.append(f"### {case['name']} · 质检没过\n\n" + "\n".join(f"- {p}" for p in qc))
        if not os.path.exists(ep):
            rows.append(f"| {case['name']} | 还没有标准答案 | {brief} |")
            continue
        level, points = diff_case(case, json.load(open(ep)), got)
        mark = {"一致": "✅ 一致", "小变化": "🟡 小变化", "要看": "🔴 要看"}[level]
        rows.append(f"| {case['name']} | {mark} | {brief} |")
        if points:
            details.append(f"### {case['name']}\n\n考的是：{case['why']}\n\n" + "\n".join(f"- {p}" for p in points) + f"\n\n报告：`{case['id']}.md`")
    md = (
        f"# prd-review 考题对比 · {os.path.basename(run_dir)}\n\n"
        "🔴 要看：PRD 类型、P0、或深度介入的页面变了，确认是规则变好了还是变坏了。🟡 小变化：P1/P2 数量、轻介入页面、逐项结论有出入，可能只是正常波动。\n\n"
        "| 考题 | 结果 | 这次 |\n| --- | --- | --- |\n" + "\n".join(rows) + "\n\n" + "\n\n".join(details) + "\n"
    )
    path = os.path.join(run_dir, "对比.md")
    open(path, "w").write(md)
    print(md)
    print(f"对比写在 {path}")


def cmd_accept(a):
    ids = a.ids.split(",") if a.ids else [c["id"] for c in load_cases()]
    os.makedirs(os.path.join(EVAL, "expected"), exist_ok=True)
    for i in ids:
        for ext in (".json", ".md"):
            src = os.path.join(a.run_dir, i + ext)
            if os.path.exists(src):
                shutil.copy(src, os.path.join(EVAL, "expected", i + ext))
        print(f"  {i} 设为标准答案")


DATA = os.path.expanduser("~/Library/Application Support/prd-review-shadow")
KIND = {
    "p0_removed": "P0 被删（误报）", "p0_rewritten": "P0 被改写", "p0_not_needed": "产品说 PRD 已写 / 不需要定（误报）",
    "page_upgraded": "「不介入」页也要出（分流判轻）", "no_design": "整条不需要设计（分流判重）", "missed": "漏判",
}


def cmd_pending(a):
    """看板上「选进考题」的纠正：按需求列出来，标明考题里有没有这道、PRD 快照在哪"""
    import glob
    st = json.load(open(os.path.join(DATA, "bot-state.json")))
    chosen = [c for c in st.get("corrections", []) if c.get("status") == "exam"]
    if not chosen:
        print("没有选进考题的纠正。在看板「流水线指标 → 复盘清单」里点「选进考题」。")
        return
    have = {c["id"] for c in load_cases()}
    by = {}
    for c in chosen:
        by.setdefault(c["work_item_id"], []).append(c)
    for wid, cs in by.items():
        snaps = sorted(glob.glob(os.path.join(DATA, "prd-snapshots", f"{wid}-r*.txt")), key=os.path.getmtime)
        print(f"## {cs[0]['req_name']}（{wid}）· {'已在考题里，要改标准答案' if wid in have else '还不是考题，要新加'}")
        print(f"   PRD 快照：{snaps[-1] if snaps else '没有（先让定时预审跑一次，或手动 prd_text.py snapshot）'}")
        for c in cs:
            parts = [KIND.get(c["kind"], c["kind"]), f"「{c['short']}」" if c.get("short") else "", f"预审：{c['before']}" if c.get("before") else "", f"→ {c['after']}" if c.get("after") else ""]
            print("   - " + " ".join(p for p in parts if p))
        print()


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--cases")
    r.add_argument("--parallel", type=int, default=3)
    c = sub.add_parser("compare")
    c.add_argument("run_dir")
    ac = sub.add_parser("accept")
    ac.add_argument("run_dir")
    ac.add_argument("ids", nargs="?")
    sub.add_parser("pending")
    a = p.parse_args()
    {"run": cmd_run, "compare": lambda a: compare(a.run_dir), "accept": cmd_accept, "pending": cmd_pending}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
