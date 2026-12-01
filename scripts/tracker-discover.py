#!/usr/bin/env python3
"""轻量需求发现与产品版 Markdown 生成器（只读，不自动发消息、不自动评论 Issue）。

  python3 scripts/tracker-discover.py github --repo owner/repo [--label design-review] [--prd-dir path]
      用 gh issue list（只读）找出带指定标签的 open issue，输出预审候选列表 JSON。
      如果 issue 正文引用了本地 Markdown PRD 路径且文件存在，prd_source 指到该文件；否则指向 gh:owner/repo#<n>。

  python3 scripts/tracker-discover.py local-md --prd-dir examples/prds [--include-done]
      扫描目录里的 *.md（跳过 README.md 和下划线开头文件），解析可选 frontmatter，输出同样的候选列表 JSON。

  python3 scripts/tracker-discover.py render-pm-doc --review outbox/review-xxx.json [--out pm-docs/xxx.md]
      按 outbox 预审结果生成一份去术语的产品版 Markdown 问题单，供设计师预览、删改、确认后再发给产品。
"""
import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

SKIP_STATUS = {"done", "archived", "skip", "closed", "cancelled", "completed", "已完成", "归档", "跳过"}
PRD_LINE_RE = re.compile(
    r"(?:^|\n)\s*(?:[-*]\s*)?(?:prd|prd_path|需求文档|文档路径)\s*[:：]\s*`?([^\s`<>()\"']+\.(?:md|markdown|txt))`?",
    re.IGNORECASE,
)
PRD_LINK_RE = re.compile(r"\[[^\]]*prd[^\]]*\]\(([^)\s]+\.(?:md|markdown|txt))\)", re.IGNORECASE)
PM_EMAIL_RE = re.compile(r"(?:^|\n)\s*(?:[-*]\s*)?(?:pm_email|产品邮箱)\s*[:：]\s*([^\s<>]+@[^\s<>]+)", re.IGNORECASE)
PM_NAME_RE = re.compile(r"(?:^|\n)\s*(?:[-*]\s*)?(?:pm|产品经理|产品)\s*[:：]\s*([^\n]+)", re.IGNORECASE)


def parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """解析 Markdown 顶部可选的简单 key: value frontmatter（不依赖第三方 YAML 库）。"""
    norm = text.replace("\r\n", "\n").replace("\r", "\n")
    if not norm.startswith("---\n"):
        return {}, norm
    end = norm.find("\n---", 4)
    if end == -1:
        return {}, norm
    raw_meta = norm[4:end].splitlines()
    body = norm[end + 4 :].lstrip("\n")
    meta: dict[str, str] = {}
    for line in raw_meta:
        s = line.strip()
        if not s or s.startswith("#") or ":" not in s:
            continue
        k, v = s.split(":", 1)
        meta[k.strip().lower()] = v.strip().strip("\"'")
    return meta, body


def first_heading(body: str) -> str | None:
    for line in body.splitlines():
        m = re.match(r"^#\s+(.+?)\s*$", line.strip())
        if m:
            return m.group(1).strip()
    return None


def resolve_prd_path(ref: str, prd_dir: Path | None) -> Path | None:
    """把 issue 正文里引用的相对 PRD 路径安全解析到 prd_dir 内（拒绝路径穿越）。"""
    if not ref or ref.startswith(("http://", "https://")) or prd_dir is None:
        return None
    base = prd_dir.expanduser().resolve()
    if not base.is_dir():
        return None
    rel = ref.strip().lstrip("./")
    candidates = [base / rel, base / Path(rel).name]
    for cand in candidates:
        try:
            resolved = cand.resolve()
            resolved.relative_to(base)
        except ValueError:
            continue
        if resolved.is_file():
            return resolved
    return None


def extract_prd_ref(body: str) -> str | None:
    m = PRD_LINE_RE.search(body) or PRD_LINK_RE.search(body)
    return m.group(1).strip() if m else None


def discover_github(repo: str, label: str, prd_dir: str | None, limit: int) -> list[dict]:
    cmd = [
        "gh", "issue", "list",
        "--repo", repo,
        "--state", "open",
        "--limit", str(limit),
        "--json", "number,title,body,author,assignees,labels,url,updatedAt",
    ]
    if label:
        cmd += ["--label", label]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise SystemExit(json.dumps({"error": (proc.stderr or proc.stdout or "gh issue list 失败").strip()}, ensure_ascii=False))
    issues = json.loads(proc.stdout or "[]")
    base_dir = Path(prd_dir).expanduser() if prd_dir else None
    out = []
    for it in issues:
        num = str(it["number"])
        body = it.get("body") or ""
        ref = extract_prd_ref(body)
        local_file = resolve_prd_path(ref, base_dir) if ref else None
        author = it.get("author") or {}
        login = author.get("login") or ""
        pm_match = PM_NAME_RE.search(body)
        email_match = PM_EMAIL_RE.search(body)
        pm_name = (pm_match.group(1).strip() if pm_match else "") or author.get("name") or login
        out.append({
            "work_item_id": num,
            "name": (it.get("title") or f"Issue #{num}").strip(),
            "prd_source": str(local_file) if local_file else f"gh:{repo}#{num}",
            "prd_url": str(local_file) if local_file else it.get("url", ""),
            "prd_kind": "local-md" if local_file else "github-issue",
            "tracker_url": it.get("url", f"https://github.com/{repo}/issues/{num}"),
            "node": label or "open",
            "pm_name": pm_name,
            "pm_handle": f"@{login}" if login else "",
            "pm_email": email_match.group(1).strip() if email_match else "",
            "labels": [lb.get("name", "") for lb in (it.get("labels") or []) if lb.get("name")],
            "updated_at": it.get("updatedAt", ""),
        })
    return out


def discover_local_md(prd_dir: str, include_done: bool) -> list[dict]:
    base = Path(prd_dir).expanduser().resolve()
    if not base.is_dir():
        raise SystemExit(json.dumps({"error": f"找不到 PRD 目录：{base}"}, ensure_ascii=False))
    out = []
    for path in sorted(base.glob("*.md")):
        if path.name.lower() == "readme.md" or path.name.startswith(("_", ".")):
            continue
        raw = path.read_text(encoding="utf-8")
        meta, body = parse_frontmatter(raw)
        status = meta.get("status", "design-review").strip()
        if not include_done and status.lower() in SKIP_STATUS:
            continue
        wid = meta.get("id") or re.sub(r"[^A-Za-z0-9._-]+", "-", path.stem).strip("-") or path.stem
        name = meta.get("title") or first_heading(body) or path.stem
        out.append({
            "work_item_id": wid,
            "name": name,
            "prd_source": str(path),
            "prd_url": str(path),
            "prd_kind": "local-md",
            "tracker_url": meta.get("tracker_url", ""),
            "node": status,
            "pm_name": meta.get("pm") or meta.get("pm_name") or "",
            "pm_handle": meta.get("pm_handle") or "",
            "pm_email": meta.get("pm_email") or "",
            "iteration": meta.get("iteration") or "",
            "labels": [x.strip() for x in meta.get("labels", "").split(",") if x.strip()],
            "updated_at": "",
        })
    return out


def render_pm_doc(review: dict) -> str:
    """把 outbox 预审结果转成给产品看的 Markdown 草稿（必须经设计师核对确认后再发出）。"""
    name = review.get("req_name") or review.get("work_item_id") or "未命名需求"
    reviewed_at = review.get("reviewed_at") or ""
    one_liner = review.get("one_liner") or ""
    p0 = review.get("p0") or []
    pm_req = review.get("pm_request") or {}
    questions = pm_req.get("questions") or []
    pages = review.get("pages") or []
    schedule = review.get("schedule") or ""
    links = review.get("links") or {}

    lines = [
        f"# 【设计预审】{name}",
        "",
        "> ⚠️ **待设计师核对确认**：请先检查、删改下面内容，确认无误后再发给产品或贴到 Issue 评论（流水线不会自动发送）。",
        "",
    ]
    meta_parts = []
    if reviewed_at:
        meta_parts.append(f"更新于 {reviewed_at}")
    if links.get("prd"):
        meta_parts.append(f"PRD：`{links['prd']}`")
    if links.get("meegle"):
        meta_parts.append(f"需求链接：{links['meegle']}")
    if meta_parts:
        lines += [" · ".join(meta_parts), ""]

    if one_liner:
        lines += ["## 一句话结论", "", one_liner, ""]

    if questions:
        lines += [f"## 需要先定的问题（P0，共 {len(questions)} 项）", ""]
        lines += ["| # | 要定什么 | 具体问题 | 建议默认 | 产品结论 |", "| --- | --- | --- | --- | --- |"]
        for idx, q in enumerate(questions, 1):
            short = str(q.get("short", "")).replace("|", "\\|")
            qtext = str(q.get("question", "")).replace("|", "\\|")
            opts = q.get("options") or []
            if opts:
                qtext += "（选项：" + " / ".join(str(o).replace("|", "\\|") for o in opts) + "）"
            suggest = str(q.get("suggest", "—")).replace("|", "\\|") if q.get("suggest") else "—"
            lines.append(f"| {idx} | **{short}** | {qtext} | {suggest} | |")
        lines.append("")
    elif p0:
        lines += [f"## 需要先定的问题（P0，共 {len(p0)} 项）", ""]
        lines += ["| # | 要定什么 | 说明 | 产品结论 |", "| --- | --- | --- | --- |"]
        for idx, item in enumerate(p0, 1):
            short = str(item.get("short", "")).replace("|", "\\|")
            detail = str(item.get("detail", "")).replace("|", "\\|")
            lines.append(f"| {idx} | **{short}** | {detail} | |")
        lines.append("")

    if pages:
        lines += ["## 页面参与方式", "", "| 页面 | 设计怎么参与 | 说明 |", "| --- | --- | --- |"]
        cell_map = {
            "设计深度介入": "需要设计稿",
            "设计降级处理": "按现有样式补局部设计",
            "设计轻介入": "设计少量参与",
            "设计不介入": "不需要设计",
            "待定": "待确认",
        }
        for pg in pages:
            pname = str(pg.get("name", "")).replace("|", "\\|")
            involvement = cell_map.get(pg.get("cell", ""), str(pg.get("cell", "")))
            reason = str(pg.get("reason") or "—").replace("|", "\\|")
            lines.append(f"| {pname} | {involvement} | {reason} |")
        lines.append("")

    if schedule:
        lines += ["## 排期参考", "", schedule, ""]

    return "\n".join(lines).rstrip() + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description="轻量需求发现与产品版 Markdown 生成器（只读）")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_gh = sub.add_parser("github", help="用 gh issue list 发现 GitHub 候选需求（只读）")
    p_gh.add_argument("--repo", default=os.environ.get("GITHUB_REPO", ""), help="owner/repo")
    p_gh.add_argument("--label", default=os.environ.get("GITHUB_DESIGN_LABEL", "design-review"), help="筛选标签")
    p_gh.add_argument("--prd-dir", default=os.environ.get("PRD_DIR", ""), help="可选：本地 Markdown PRD 目录")
    p_gh.add_argument("--limit", type=int, default=50)

    p_md = sub.add_parser("local-md", help="扫描本地 Markdown PRD 目录")
    p_md.add_argument("--prd-dir", default=os.environ.get("PRD_DIR", ""), help="Markdown PRD 文件夹")
    p_md.add_argument("--include-done", action="store_true", help="包含已完成/归档的 PRD")

    p_pm = sub.add_parser("render-pm-doc", help="从 outbox 预审结果生成产品版 Markdown 草稿")
    p_pm.add_argument("--review", required=True, help="outbox/review-*.json 路径")
    p_pm.add_argument("--out", default="", help="输出文件路径（省略则打印到 stdout）")

    args = parser.parse_args()
    if args.cmd == "github":
        if not args.repo:
            raise SystemExit(json.dumps({"error": "缺少 --repo（或在 config.env 里填 GITHUB_REPO=owner/repo）"}, ensure_ascii=False))
        res = discover_github(args.repo, args.label, args.prd_dir or None, args.limit)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif args.cmd == "local-md":
        if not args.prd_dir:
            raise SystemExit(json.dumps({"error": "缺少 --prd-dir（或在 config.env 里填 PRD_DIR）"}, ensure_ascii=False))
        res = discover_local_md(args.prd_dir, args.include_done)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    elif args.cmd == "render-pm-doc":
        review = json.loads(Path(args.review).read_text(encoding="utf-8"))
        md = render_pm_doc(review)
        if args.out:
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(md, encoding="utf-8")
            print(str(out_path))
        else:
            sys.stdout.write(md)


if __name__ == "__main__":
    main()
