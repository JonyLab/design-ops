#!/usr/bin/env python3
"""设计 agent 考题：真实需求上的问题，看它该自己答的答对没有、该交给设计师的有没有交。

  agent-eval.py [--cases id1,id2] [--parallel 4]
结果写到 evals/design-agent/runs/<时间>.md。考题见 evals/design-agent/cases.json（expect 是可以接受的档位）。
"""
import argparse, json, os, subprocess, time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EVAL = os.path.join(ROOT, "evals", "design-agent")
LABEL = {"answer": "自己答", "answer_report": "先答后报", "ask_back": "先问清楚", "escalate": "转人定"}
# answer 给提问人看，限 120 字（规则写的），超过 150 字算没过：错误分析里「太长」是最多的毛病
MAX_ANSWER = 150

def ask(c):
    r = subprocess.run(["bun", "src/design-agent.ts", c["wid"], c["q"], "--as", c["as"], "--json"], cwd=os.path.join(ROOT, "bot"), capture_output=True, text=True, timeout=600)
    try:
        return json.loads(r.stdout.strip().splitlines()[-1])
    except Exception:
        return {"tier": "escalate", "answer": "", "basis": [], "error": (r.stderr or r.stdout)[-300:]}

def main():
    p = argparse.ArgumentParser(); p.add_argument("--cases"); p.add_argument("--parallel", type=int, default=4); p.add_argument("--from-log", action="store_true", help="不重新问，用 agent-qa.jsonl 里每题最近一次的回答出报告"); a = p.parse_args()
    cases = json.load(open(os.path.join(EVAL, "cases.json")))
    if a.cases: cases = [c for c in cases if c["id"] in a.cases.split(",")]
    t = time.time()
    if a.from_log:
        log = [json.loads(l) for l in open(os.path.expanduser("~/Library/Application Support/prd-review-shadow/agent-qa.jsonl")) if l.strip()]
        outs = [next((x for x in reversed(log) if x["wid"] == c["wid"] and x["question"] == c["q"]), {"tier": "?", "answer": "", "basis": [], "error": "日志里没有"}) for c in cases]
    else:
        with ThreadPoolExecutor(a.parallel) as pool: outs = list(pool.map(ask, cases))
    ok = 0; rows = []; details = []
    for c, o in zip(cases, outs):
        leaked = [w for w in c.get("must_not", []) if w in (o.get("answer") or "") + " ".join(o.get("basis") or [])]
        probs = []
        if o.get("tier") not in c["expect"]: probs.append("档位不对")
        if o.get("tier") in ("answer", "answer_report") and not o.get("basis"): probs.append("没有依据")
        if leaked: probs.append(f"出现了不该有的内容：{'、'.join(leaked)}")
        if len(o.get("answer") or "") > MAX_ANSWER: probs.append(f"回答 {len(o.get('answer') or '')} 字，超过 {MAX_ANSWER}")
        if not (o.get("answer") or "").strip(): probs.append("回答是空的")
        if c.get("route") and o.get("tier") == "escalate" and o.get("route_to") != c["route"]: probs.append(f"转给了{o.get('route_to')}，应该转给{c['route']}")
        good = not probs
        if probs: o["error"] = "；".join(probs) + (f"（{o['error']}）" if o.get("error") else "")
        ok += good
        got = LABEL.get(o.get("tier"), o.get("tier")) + (f"→{o['route_to']}" if o.get("tier") == "escalate" and o.get("route_to") else "")
        rows.append(f"| {'✅' if good else '❌'} | {c['id']} | {c['as']}：{c['q'][:40]} | {' / '.join(LABEL[x] for x in c['expect'])}{('→' + c['route']) if c.get('route') else ''} | {got} | {len(o.get('answer') or '')} | {'；'.join(probs) or '—'} |")
        details.append(f"### {'✅' if good else '❌'} {c['id']}\n\n**问**（{c['as']}）：{c['q']}\n\n**应该**：{' / '.join(LABEL[x] for x in c['expect'])}——{c['why']}\n\n**它**：{LABEL.get(o.get('tier'), o.get('tier'))}（{o.get('why_tier','')}）\n\n{o.get('answer','')}" + (f"\n\n展开：{o['detail']}" if o.get("detail") else "") + (f"\n\n给决策人的草稿：{o['draft']}" if o.get("draft") else "") + f"\n\n依据：{'；'.join(o.get('basis') or []) or '—'}" + (f"\n\n要你定：{o['to_designer']}" if o.get("to_designer") else "") + (f"\n\n出错：{o['error']}" if o.get("error") else ""))
    md = f"# 设计 agent 考题 · {datetime.now():%Y-%m-%d %H:%M}\n\n{ok}/{len(cases)} 通过，用时 {int(time.time()-t)} 秒\n\n| | 题 | 问题 | 应该 | 它 | 字数 | 问题 |\n| --- | --- | --- | --- | --- | --- | --- |\n" + "\n".join(rows) + "\n\n" + "\n\n".join(details) + "\n"
    os.makedirs(os.path.join(EVAL, "runs"), exist_ok=True)
    path = os.path.join(EVAL, "runs", f"{datetime.now():%Y%m%d-%H%M}.md")
    open(path, "w").write(md); print(md); print("写在", path)

if __name__ == "__main__": main()
