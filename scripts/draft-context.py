#!/usr/bin/env python3
"""在稿子的 worktree 根目录写 CLAUDE.local.md，让在这个文件夹里新开的 Claude 对话一进来就知道这份稿子的来龙去脉，
并知道改完怎么同步 demo 和分享页。文件会加进 git 的 info/exclude，不会被提交。

  scripts/draft-context.py --draft <出稿任务 id>            # 从机器人状态 bot-state.json 读
  scripts/draft-context.py --job <job.json> --result <result.json>   # 出稿助手刚出完、机器人还没收到时用
"""
import argparse
import json
import os
import re
import subprocess

DATA = os.path.expanduser("~/Library/Application Support/prd-review-shadow")
SCRIPTS = os.path.dirname(os.path.abspath(__file__))


def load(args):
    if args.draft:
        s = json.load(open(os.path.join(DATA, "bot-state.json")))
        d = s["drafts"][args.draft]
        history = [
            x["job"].get("feedback")
            for x in s["drafts"].values()
            if x["job"]["work_item_id"] == d["job"]["work_item_id"] and x["job"].get("feedback")
        ]
        answers = []
        for r in s.get("requests", {}).values():
            if (
                r["req"]["work_item_id"] == d["job"]["work_item_id"]
                and r.get("status") == "answered"
                and (not r["req"]["id"].startswith("test-") or d["job"]["work_item_id"].startswith("test-"))
            ):
                answers += [f"{a['short']}：{'；'.join(filter(None, [a.get('choice'), a.get('note')]))}" for a in r.get("answers", [])]
        return d["job"], d.get("result") or {}, history, answers
    job = json.load(open(args.job))
    result = json.load(open(args.result)) if args.result else {}
    return job, result, [job["feedback"]] if job.get("feedback") else [], [f"{a['short']}：{a['answer']}" for a in job.get("answers", [])]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--draft")
    ap.add_argument("--job")
    ap.add_argument("--result")
    args = ap.parse_args()
    job, r, history, answers = load(args)
    wt = r.get("worktree") or job["worktree"]
    branch = r.get("branch") or job["branch"]
    wid = job["work_item_id"]
    route = None
    m = re.search(r"/prototypes/[\w-]+", (r.get("preview") or {}).get("steps", "") + " " + (job.get("note") or ""))
    if m:
        route = m.group(0)
    links = job.get("links") or {}
    pages = r.get("pages") or [{"name": p["name"], "method": p["method"]} for p in job.get("pages", [])]

    lines = [
        f"# 稿子说明：{job['req_name']}（AI 出稿，可以在这里继续调）",
        "",
        "这个文件夹是「设计预审」流水线给这条需求出的设计稿。设计师会在这里开对话让你继续调设计：听他说要改哪里，直接改原型代码，改完让他在本机预览里看。",
        "",
        "## 这份稿子",
        f"- 需求：{job['req_name']}（编号 {wid}）",
        f"- 分支：`{branch}`（只在这个分支上改和提交，**不 push**，不切分支，不动 ~/Projects/design-system 主目录）",
        f"- 原型入口：`{route or '见 apps/playground/src/pages/prototypes/ 下这次新增的目录'}`",
        "- 页面：" + "；".join(f"{p['name']}（{p.get('how') or p.get('method', '')}）" for p in pages),
    ]
    if r.get("summary"):
        lines.append(f"- 上次出稿说明：{r['summary']}")
    lines += ["", "## 资料（改之前先看）"]
    if job.get("report_path"):
        lines.append(f"- 预审报告（需求速览、P0/P1、页面分流和出稿说明、研发待定的默认处理）：{job['report_path']}")
    for k, label in (("report_doc", "预审详情"), ("pm_doc", "产品版预审文档"), ("prd", "PRD")):
        if links.get(k):
            lines.append(f"- {label}：{links[k]}")
    if answers:
        lines.append("- 产品答复（按这些结论出稿）：" + "；".join(answers))
    if history:
        lines.append("- 设计师之前的重出意见：" + "；".join(history))
    lines += [
        "- 设计规则：仓库的 CLAUDE.md、docs/design-collab-workflow.md 第 2 节；用组件库真实组件和 mock 数据，只改原型目录，不改组件库和业务代码。",
        "",
        "## 怎么预览",
        f"`cd {wt}/apps/playground && vp dev`，打开终端里给的地址加 `{route or '/prototypes/...'}`。改完代码页面会自动刷新。",
        "",
        "## 改完之后（设计师说「好了」「更新 demo」「更新分享页」时做）",
        "1. 在仓库根目录跑仓库的 lint 和设计规范检查（命令见设计系统仓库的 CLAUDE.md），零错误零警告，不用 disable 注释绕过。",
        f"2. 提交到 `{branch}`，提交信息用中文，例如 `proto(<slug>): <改了什么>`。不 push。",
        f"3. 更新可操作 demo（地址不变）：`zsh {SCRIPTS}/build-share-demo.sh {wt} {route or '<原型路由>'} \"{DATA}/draft-results/{wid}-tweak/demo\"`，"
        f"再用分享平台的 request_upload_token（kind=bundle，slug=`ai-draft-{wid}-demo`，access_level=tenant_internal）按返回的 curl 上传 zip。",
        f"4. 更新分享页（地址不变）：重新截 2～10 张关键状态，按原分享页的结构做单文件 HTML（截图 base64 内嵌，顶部保留「▶ 打开可操作 demo」），"
        f"用分享平台上传，slug=`ai-draft-{wid}`，access_level=tenant_internal。",
    ]
    if r.get("demo_url") or r.get("share_url"):
        lines.append(f"5. 告诉设计师链接没变：demo {r.get('demo_url', '（还没有）')}；分享页 {r.get('share_url', '（还没有）')}。转出去的人刷新就能看到新版。")
    lines += [
        "",
        "## 不要做",
        "- 不 push、不开 PR、不合并；不给产品或任何人发消息（发给产品必须经过设计师在机器人里确认）。",
        "- 改动影响到 PRD 结论（例如要产品重新拍板）时，先停下来告诉设计师，让他在 Slack 里用「再问一句」问产品。",
    ]

    path = os.path.join(wt, "CLAUDE.local.md")
    with open(path, "w") as f:
        f.write("\n".join(lines) + "\n")
    common = subprocess.check_output(["git", "-C", wt, "rev-parse", "--git-common-dir"], text=True).strip()
    if not os.path.isabs(common):
        common = os.path.join(wt, common)
    exclude = os.path.join(common, "info", "exclude")
    os.makedirs(os.path.dirname(exclude), exist_ok=True)
    cur = open(exclude).read() if os.path.exists(exclude) else ""
    if "CLAUDE.local.md" not in cur.split("\n"):
        with open(exclude, "a") as f:
            f.write(("" if cur.endswith("\n") or not cur else "\n") + "CLAUDE.local.md\n")
    print(path)


if __name__ == "__main__":
    main()
