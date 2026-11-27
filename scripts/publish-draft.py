#!/usr/bin/env python3
"""一条命令把 Claude Design 画布发布成分享平台上的「可操作 demo」和「AI 设计稿说明页」，两页一起更新，地址不变。

    python3 scripts/publish-draft.py --wid <需求编号> --canvas-dir <画布文件目录> --canvas-url <画布地址> \
        --canvas-version <画布版本> --demo-token <上传凭证> --page-token <上传凭证> [--summary 本版改了什么]

上传凭证用分享平台的 request_upload_token 申请两次：
  demo：kind=bundle，slug=ai-draft-<需求编号>-demo；说明页：kind=single，slug=ai-draft-<需求编号>；access_level=tenant_internal。
做的事：export-canvas.py 导出 demo 并给每一屏截图 → build-share-page.py 生成说明页 → share-upload.sh 传两页 →
记到数据目录 canvas-sync.json（需求编号 → 画布地址、已发布的画布版本、第几版、两页地址），出稿助手按它判断画布有没有新改动。
版本号自动 +1。需求名、预审详情 / 产品版 / PRD 链接从 state.json 取。
"""
import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = Path.home() / "Library/Application Support/prd-review-shadow"
SYNC = DATA / "canvas-sync.json"
def _cfg(key: str) -> str:
    """先读环境变量，再读仓库根目录的 config.env"""
    if os.environ.get(key):
        return os.environ[key]
    cfg = HERE.parent / "config.env"
    if cfg.exists():
        for line in cfg.read_text().splitlines():
            m = re.match(rf"\s*{key}=(.*)", line)
            if m:
                return m.group(1).strip().strip('"')
    return ""


# 分享页地址前缀：页面地址 = 前缀/<slug>，例如 https://share.example.com/p/<你的名字>
VIBE = _cfg("SHARE_BASE_URL").rstrip("/")


def run(cmd: list[str]) -> str:
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"失败：{' '.join(cmd[:3])}…\n{r.stderr[-1500:]}")
    return r.stdout.strip().splitlines()[-1] if r.stdout.strip() else ""


def main() -> None:
    ap = argparse.ArgumentParser()
    for k in ("wid", "canvas-dir", "canvas-url", "canvas-version", "demo-token", "page-token"):
        ap.add_argument(f"--{k}", required=True)
    ap.add_argument("--summary", default="")
    ap.add_argument("--version", help="第几版，默认在上次发布的基础上 +1")
    a = ap.parse_args()

    items = json.loads((DATA / "state.json").read_text())["items"]
    it = items.get(a.wid, {})
    name = it.get("name") or a.wid
    sync = json.loads(SYNC.read_text()) if SYNC.exists() else {}
    prev = sync.get(a.wid, {})
    version = a.version or str(int(prev.get("version", 0)) + 1)

    out_root = DATA / "draft-results" / f"{a.wid}-publish"
    out_root.mkdir(parents=True, exist_ok=True)
    proj = Path(a.canvas_dir) / "project"
    canvas = json.loads((proj / "canvas.json").read_text())
    used = set()
    for f in canvas.get("boards", {}):
        p = proj / f
        if p.exists():
            used |= {m + ".dc.html" for m in re.findall(r'<dc-import[^>]*\bname="([^"]+)"', p.read_text())}
    screens = [f for f in canvas.get("order", list(canvas["boards"])) if f in canvas["boards"] and f not in used]

    shots = out_root / "shots"
    for p in shots.glob("*.png"):
        p.unlink()
    shot_args = sum((["--shot", f"{f}={f[:-len('.dc.html')]}"] for f in screens), [])
    exp = json.loads(run([sys.executable, str(HERE / "export-canvas.py"), a.canvas_dir, str(out_root / "demo"), "--shots", str(shots), *shot_args]))

    links = []
    for k, label in (("report_doc_url", "预审详情"), ("pm_doc_url", "产品版预审"), ("prd_url", "PRD")):
        if it.get(k):
            links += ["--link", f"{label}={it[k]}"]
    demo_url = f"{VIBE}/ai-draft-{a.wid}-demo/frame"
    page = out_root / "share.html"
    run([sys.executable, str(HERE / "build-share-page.py"), a.canvas_dir, str(shots), str(page),
         "--name", name, "--version", version, "--demo-url", demo_url, "--summary", a.summary, *links])

    if not VIBE:
        sys.exit("缺少 SHARE_BASE_URL（见 config.example.env）")
    up = str(HERE / "share-upload.sh")
    run(["zsh", up, exp["zip"], a.demo_token, f"ai-draft-{a.wid}-demo", "bundle", f"{name} · 可操作 demo",
         f"{name} 第 {version} 版可点击设计稿（{len(screens)} 屏），供产品和研发评审，数据为示例。"])
    run(["zsh", up, str(page), a.page_token, f"ai-draft-{a.wid}", "single", f"{name} · AI 设计稿",
         f"{name} 第 {version} 版设计稿说明：各屏截图、方向取舍、出稿假设和设计系统说明，供产品和研发评审。"])

    share_url = f"{VIBE}/ai-draft-{a.wid}"
    sync[a.wid] = {"canvas_url": a.canvas_url, "canvas_version": a.canvas_version, "version": int(version),
                   "demo_url": demo_url, "share_url": share_url, "screens": len(screens),
                   "published_at": dt.datetime.now(dt.timezone.utc).isoformat()}
    tmp = SYNC.with_suffix(".tmp")
    tmp.write_text(json.dumps(sync, ensure_ascii=False, indent=2))
    os.replace(tmp, SYNC)
    print(json.dumps({"version": int(version), "screens": len(screens), "demo_url": demo_url, "share_url": share_url,
                      "screenshots": [str(p) for p in sorted(shots.glob("*.png"))]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
