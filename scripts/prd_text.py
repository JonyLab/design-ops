#!/usr/bin/env python3
"""PRD 原文快照和改动对比，给预审定时任务第 2 步用（判断 PRD 改得大不大）。

  prd_text.py snapshot <work_item_id> <prd_source>
      支持三种来源：
      1) 本机 Markdown / 文本文件（路径或 file://...）
      2) GitHub Issue（https://github.com/<owner>/<repo>/issues/<n> 或 gh:<owner>/<repo>#<n>，用 gh 命令行只读）
      3) 飞书文档链接（用 lark-cli 读）
      存成纯文本 prd-snapshots/<work_item_id>-r<revision>.txt（每条需求只留最近 3 版），
      输出 {"revision_id", "path", "previous"}；previous 是上一份快照的路径，没有为 null。
  prd_text.py diff <old.txt> <new.txt>
      按段落比较，输出 {"changed": 改动处数, "chars": 改动字数, "blocks": [{"old", "new"}]}，blocks 最多 6000 字。
"""
import difflib
import glob
import hashlib
import html
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

DATA = os.path.expanduser(os.environ.get("PRD_REVIEW_DIR", "~/Library/Application Support/prd-review-shadow"))
SNAP = os.path.join(DATA, "prd-snapshots")
KEEP = 3
GH_ISSUE_URL_RE = re.compile(r"^https?://github\.com/([^/]+/[^/]+)/issues/(\d+)(?:[/?#].*)?$")
GH_SHORT_RE = re.compile(r"^gh:([^/#]+/[^/#]+)#(\d+)$")


def to_text(content: str) -> str:
    c = re.sub(r"<(h\d)[^>]*>", "\n## ", content)
    c = re.sub(r"</?(p|li|tr|div|hr|br)[^>]*>", "\n", c)
    c = re.sub(r"<td[^>]*>", " | ", c)
    c = re.sub(r"<[^>]+>", "", c)
    c = html.unescape(c)
    lines = [re.sub(r"[ \t]+", " ", l).strip() for l in c.split("\n")]
    return "\n".join(l for l in lines if l) + "\n"


def normalize_markdown(content: str) -> str:
    lines = [re.sub(r"[ \t]+", " ", l).rstrip() for l in content.replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    return "\n".join(l for l in lines if l.strip()) + "\n"


def safe_wid(wid: str) -> str:
    clean = re.sub(r"[^A-Za-z0-9._-]+", "_", wid.strip())
    if not clean or clean in (".", ".."):
        raise SystemExit(json.dumps({"error": f"无效的需求编号：{wid}"}, ensure_ascii=False))
    return clean


def parse_local_path(source: str) -> Path | None:
    if source.startswith("file://"):
        parsed = urlparse(source)
        return Path(unquote(parsed.path)).expanduser()
    if source.startswith(("http://", "https://", "gh:")):
        return None
    p = Path(source).expanduser()
    if p.exists() or source.startswith(("/", "./", "../", "~/")) or source.lower().endswith((".md", ".markdown", ".txt")):
        return p
    return None


def parse_github_issue(source: str) -> tuple[str, str] | None:
    m = GH_ISSUE_URL_RE.match(source) or GH_SHORT_RE.match(source)
    return (m.group(1), m.group(2)) if m else None


def save_snapshot(wid: str, rev: str, text: str) -> None:
    w = safe_wid(wid)
    os.makedirs(SNAP, exist_ok=True)
    olds = sorted(glob.glob(os.path.join(SNAP, f"{w}-r*.txt")), key=os.path.getmtime)
    path = os.path.join(SNAP, f"{w}-r{rev}.txt")
    prev = next((p for p in reversed(olds) if p != path), None)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    for p in [p for p in olds if p != path][: max(0, len(olds) + 1 - KEEP)]:
        os.remove(p)
    print(json.dumps({"revision_id": rev, "path": path, "previous": prev}, ensure_ascii=False))


def snapshot(wid: str, source: str) -> None:
    local = parse_local_path(source)
    if local is not None:
        if not local.is_file():
            raise SystemExit(json.dumps({"error": f"找不到本地 PRD 文件：{local}"}, ensure_ascii=False))
        raw = local.read_text(encoding="utf-8")
        text = normalize_markdown(raw)
        rev = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]
        save_snapshot(wid, rev, text)
        return

    gh_issue = parse_github_issue(source)
    if gh_issue is not None:
        repo, number = gh_issue
        proc = subprocess.run(
            ["gh", "issue", "view", number, "--repo", repo, "--json", "title,body,updatedAt,url"],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise SystemExit(json.dumps({"error": (proc.stderr or proc.stdout or "gh 读取失败").strip()}, ensure_ascii=False))
        data = json.loads(proc.stdout)
        raw = f"# {data.get('title', '').strip()}\n\n{data.get('body') or ''}"
        text = normalize_markdown(raw)
        rev = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]
        save_snapshot(wid, rev, text)
        return

    out = subprocess.run(["lark-cli", "docs", "+fetch", "--as", "user", "--doc", source], capture_output=True, text=True).stdout
    d = json.loads(out)
    if not d.get("ok"):
        raise SystemExit(json.dumps({"error": (d.get("error") or {}).get("message", "读取失败")}, ensure_ascii=False))
    doc = d["data"]["document"]
    rev = str(doc.get("revision_id"))
    save_snapshot(wid, rev, to_text(doc["content"]))


def diff(a: str, b: str) -> None:
    old = open(a, encoding="utf-8").read().splitlines()
    new = open(b, encoding="utf-8").read().splitlines()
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
