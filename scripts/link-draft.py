#!/usr/bin/env python3
"""把手工让 AI 出的稿子登记成某个需求的一次出稿。

机器人会发「出稿完成」消息（带截图），之后「快审通过」「重出」「打开预览」照常用；
重出时出稿助手在这个分支上接着改。台账阶段改为「待快审」。

用法：
  scripts/link-draft.py --wid member-points \
      --worktree ~/Projects/design-system/.claude/worktrees/member-points-draft-a76f62 \
      --summary "一句话说出了什么" --pages "批次列表,合约详情" \
      --shots a.png b.png [--share-url https://share.example.com/p/...]

--wid 是 state.json 里的需求编号（Meegle 编号或手工加的 id），需求名、报告、链接都从那里取。
"""
import argparse
import json
import os
import shutil
import subprocess
from datetime import datetime, timedelta, timezone

DATA = os.path.expanduser("~/Library/Application Support/prd-review-shadow")


def git(wt: str, *args: str) -> str:
    return subprocess.check_output(["git", "-C", wt, *args], text=True).strip()


def main() -> None:
    ap = argparse.ArgumentParser(description="登记手工出的稿子")
    ap.add_argument("--wid", required=True, help="state.json 里的需求编号")
    ap.add_argument("--worktree", required=True, help="稿子所在的 worktree 路径")
    ap.add_argument("--name", help="需求名，默认取 state.json")
    ap.add_argument("--summary", default="", help="两三句：出了什么、重点看哪里")
    ap.add_argument("--pages", default="", help="页面名，逗号分隔")
    ap.add_argument("--method", default="playground", help="出稿方式，默认 playground")
    ap.add_argument("--shots", nargs="*", default=[], help="截图（最多 4 张发到 Slack）")
    ap.add_argument("--share-url", help="已有的分享页地址（分享平台等）")
    ap.add_argument("--preview", help="本机打开稿子的命令和路由")
    a = ap.parse_args()

    wt = os.path.abspath(os.path.expanduser(a.worktree))
    branch = git(wt, "rev-parse", "--abbrev-ref", "HEAD")
    commit = git(wt, "rev-parse", "--short", "HEAD")
    dirty = bool(git(wt, "status", "--porcelain"))

    items = json.load(open(os.path.join(DATA, "state.json")))["items"]
    item = items.get(a.wid)
    if item is None and not a.wid.startswith("test-"):
        raise SystemExit(f"state.json 里没有需求 {a.wid}，先确认编号")
    item = item or {}
    name = a.name or item.get("name") or a.wid

    stamp = datetime.now(timezone(timedelta(hours=8))).strftime("%Y%m%d%H%M%S")
    job_id = f"{a.wid}-linked-{stamp}"
    shot_dir = os.path.join(DATA, "draft-results", job_id)
    os.makedirs(shot_dir, exist_ok=True)
    shots = []
    for i, p in enumerate(a.shots[:4], 1):
        p = os.path.expanduser(p)
        dst = os.path.join(shot_dir, f"{i:02d}-{os.path.basename(p)}")
        shutil.copyfile(p, dst)
        shots.append(dst)

    summary = a.summary or "手工出的稿子，登记进出稿流程。"
    if dirty:
        summary += "（分支上还有未提交的改动）"
    result = {
        "job_id": job_id,
        "status": "ok",
        "linked": {
            "work_item_id": a.wid,
            "req_name": name,
            "report_path": item.get("report", ""),
            "links": {
                k: v
                for k, v in {
                    "report_doc": item.get("report_doc_url"),
                    "pm_doc": item.get("pm_doc_url"),
                    "prd": item.get("prd_url"),
                }.items()
                if v
            },
        },
        "branch": branch,
        "worktree": wt,
        "commit": commit,
        "summary": summary,
        "pages": [{"name": p.strip(), "method": a.method} for p in a.pages.split(",") if p.strip()],
        "screenshots": shots,
        "preview": {"steps": a.preview or f"cd {wt}/apps/playground\nvp dev"},
        "finished_at": datetime.now(timezone.utc).isoformat(),
    }
    if a.share_url:
        result["share_url"] = a.share_url
    out = os.path.join(DATA, "draft-results", f"{job_id}.json")
    with open(out + ".tmp", "w") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    os.replace(out + ".tmp", out)
    print(f"已登记 {name}（{branch} @ {commit}），机器人 30 秒内私信你")


if __name__ == "__main__":
    main()
