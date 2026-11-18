#!/usr/bin/env python3
"""PRD 原文快照和改动对比，给预审定时任务第 2 步用（判断 PRD 改得大不大）。

  prd_text.py snapshot <work_item_id> <prd_url>
      用 lark-cli 读 PRD，存成纯文本 prd-snapshots/<work_item_id>-r<revision>.txt（每条需求只留最近 3 版），
      输出 {"revision_id", "path", "previous"}；previous 是上一份快照的路径，没有为 null。
  prd_text.py diff <old.txt> <new.txt>
      按段落比较，输出 {"changed": 改动处数, "chars": 改动字数, "blocks": [{"old", "new"}]}，blocks 最多 6000 字。
"""
import difflib
import glob
import html
import json
import os
import re
import subprocess
import sys

DATA = os.path.expanduser("~/Library/Application Support/prd-review-shadow")
SNAP = os.path.join(DATA, "prd-snapshots")
KEEP = 3


def to_text(content: str) -> str:
    c = re.sub(r"<(h\d)[^>]*>", "\n## ", content)
    c = re.sub(r"</?(p|li|tr|div|hr|br)[^>]*>", "\n", c)
    c = re.sub(r"<td[^>]*>", " | ", c)
    c = re.sub(r"<[^>]+>", "", c)
    c = html.unescape(c)
    lines = [re.sub(r"[ \t]+", " ", l).strip() for l in c.split("\n")]
    return "\n".join(l for l in lines if l) + "\n"


def snapshot(wid: str, url: str) -> None:
    out = subprocess.run(["lark-cli", "docs", "+fetch", "--as", "user", "--doc", url], capture_output=True, text=True).stdout
    d = json.loads(out)
    if not d.get("ok"):
        raise SystemExit(json.dumps({"error": (d.get("error") or {}).get("message", "读取失败")}, ensure_ascii=False))
    doc = d["data"]["document"]
    rev = doc.get("revision_id")
    os.makedirs(SNAP, exist_ok=True)
    olds = sorted(glob.glob(os.path.join(SNAP, f"{wid}-r*.txt")), key=os.path.getmtime)
    path = os.path.join(SNAP, f"{wid}-r{rev}.txt")
    prev = next((p for p in reversed(olds) if p != path), None)
    with open(path, "w") as f:
        f.write(to_text(doc["content"]))
    for p in [p for p in olds if p != path][: max(0, len(olds) + 1 - KEEP)]:
        os.remove(p)
    print(json.dumps({"revision_id": rev, "path": path, "previous": prev}, ensure_ascii=False))


def diff(a: str, b: str) -> None:
    old = open(a).read().splitlines()
    new = open(b).read().splitlines()
    blocks, chars, budget = [], 0, 6000
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, old, new, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        o, n = "\n".join(old[i1:i2]), "\n".join(new[j1:j2])
        chars += max(len(o), len(n))
        if budget > 0:
            blk = {"old": o[:1500], "new": n[:1500]}
            budget -= len(blk["old"]) + len(blk["new"])
            blocks.append(blk)
    changed = sum(1 for t, *_ in difflib.SequenceMatcher(None, old, new, autojunk=False).get_opcodes() if t != "equal")
    print(json.dumps({"changed": changed, "chars": chars, "truncated": budget <= 0, "blocks": blocks}, ensure_ascii=False))


if __name__ == "__main__":
    cmd, *args = sys.argv[1:]
    {"snapshot": snapshot, "diff": diff}[cmd](*args)
