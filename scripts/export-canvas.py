#!/usr/bin/env python3
"""把 Claude Design 画布导出成能独立打开的网页包（文件夹 + zip），可选在本机截图。

    python3 scripts/export-canvas.py <画布文件目录> <输出目录> [--shots <截图目录>] [--shot 文件.dc.html=名字 ...]

<画布文件目录>：出稿助手用 Artifact 工具 read 画布时保存文件的那个目录，里面要有
  project/canvas.json、project/*.dc.html、project/ds/<设计系统>/…（组件包、样式、字体），
  以及 artifact-type/dc-runtime.js（画布运行时，导出后改名 support.js，每个 .dc.html 都引用 ./support.js）。

做的事：
  1. project/ 下的文件原样拷到 <输出目录>/，每个放了 .dc.html 的文件夹都放一份 support.js；
  2. 生成 index.html：按画布顺序列出每一屏（标题来自 canvas.json；被别的屏引用的组件屏不列），点了整页打开；
     每屏左下角加可收起的原型工具条（上一屏 / 屏幕列表 / 下一屏），默认收起。分享平台不允许页面里嵌页面，所以不用 iframe；
  3. 打成 <输出目录>.zip（分享平台 request_upload_token kind=bundle 上传，分享地址用页面地址加 /frame）；
  4. 带 --shots 时起一个本机临时服务，用本机 Chrome 无头模式按 1440 宽截图（CHROME_BIN 可改），默认截画布顺序前 4 屏，
     --shot 可指定截哪几屏和文件名（文件名不带空格和斜杠），截图文件名带两位序号。
最后一行打印 JSON：{"dir", "zip", "boards":[{"file","title"}], "screenshots":[...]}。
全部只用相对地址、不连外网（分享平台打包上传只允许相对地址）。
"""
import argparse
import html
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import zipfile
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def fail(msg: str) -> None:
    print(msg, file=sys.stderr)
    sys.exit(1)


def boards_of(canvas: dict, project: Path) -> list[dict]:
    """画布顺序（order，没写就按 boards）里每一屏的文件和标题；只留文件真在的。
    被别的屏 <dc-import> 引用的是组件（零件），标 component，不进屏幕列表。"""
    boards = canvas.get("boards") or {}
    order = canvas.get("order") or list(boards)
    files = [f for f in order if f.endswith(".dc.html") and (project / f).is_file()]
    imported = set()
    for f in files:
        imported |= set(re.findall(r'<dc-import[^>]*\sname="([^"]+)"', (project / f).read_text(encoding="utf-8")))
    out = []
    for f in files:
        b = boards.get(f) or {}
        stem = Path(f).name.removesuffix(".dc.html")
        title = b.get("title") or stem
        out.append({"file": f, "title": title, "w": b.get("w"), "h": b.get("h"), "fill": b.get("expand") == "fill",
                    "component": stem in imported or title.startswith("组件")})
    return out


def label(i: int, b: dict) -> str:
    return b["title"] if b["title"][:1].isdigit() else f"{i + 1:02d} {b['title']}"


# 首页：只列屏幕，点了整页打开（分享平台不允许页面里再嵌页面，所以不用 iframe）
INDEX = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title>
<style>
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; font: 14px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; color: #18181b; background: #fafafa; }}
  main {{ max-width: 720px; margin: 0 auto; padding: 48px 16px; }}
  h1 {{ margin: 0; font-size: 22px; font-weight: 600; }}
  p {{ margin: 6px 0 24px; color: #52525b; }}
  ol {{ list-style: none; margin: 0; padding: 0; border: 1px solid #e4e4e7; border-radius: 10px; background: #fff; overflow: hidden; }}
  li + li {{ border-top: 1px solid #f4f4f5; }}
  a {{ display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 16px; color: inherit; text-decoration: none; }}
  a:hover, a:focus-visible {{ background: #f4f4f5; outline: none; }}
  a span {{ color: #71717a; font-size: 13px; flex-shrink: 0; }}
</style>
</head>
<body>
<main>
  <h1>{title}</h1>
  <p>示例数据，按钮能点，不会真的提交。点一屏整页打开，左下角的小圆钮可以切上一屏、下一屏、回到这里。</p>
  <ol>
{items}
  </ol>
</main>
</body>
</html>
"""


def write_index(out: Path, title: str, screens: list[dict]) -> None:
    items = "\n".join(
        f'    <li><a href="{html.escape(b["file"])}">{html.escape(label(i, b))}<span>打开 →</span></a></li>'
        for i, b in enumerate(screens)
    )
    (out / "index.html").write_text(INDEX.format(title=html.escape(title), items=items), encoding="utf-8")


# 每屏左下角的原型工具条：默认收起成小圆钮，点开有上一屏 / 屏幕列表 / 下一屏，记住展开状态
BAR = """
<div id="dcx-bar" style="position:fixed;left:16px;bottom:16px;z-index:2147483647;font:13px/1.4 -apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;color:#18181b">
<button type="button" id="dcx-open" aria-label="展开原型工具条" style="width:36px;height:36px;border-radius:999px;border:1px solid #d4d4d8;background:#fff;box-shadow:0 4px 12px rgba(0,0,0,.12);cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>
<div id="dcx-panel" hidden style="display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:10px;border:1px solid #d4d4d8;background:#fff;box-shadow:0 4px 12px rgba(0,0,0,.12)">
<a href="{prev}" aria-label="上一屏" style="padding:4px 8px;border-radius:6px;color:inherit;text-decoration:none;{prev_style}">‹ 上一屏</a>
<a href="{index}" style="padding:4px 8px;border-radius:6px;color:inherit;text-decoration:none;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{pos} {title}</a>
<a href="{next}" aria-label="下一屏" style="padding:4px 8px;border-radius:6px;color:inherit;text-decoration:none;{next_style}">下一屏 ›</a>
<button type="button" id="dcx-close" aria-label="收起原型工具条" style="border:0;background:none;cursor:pointer;color:#71717a;padding:4px 6px">×</button>
</div>
</div>
<script>
(function () {
  var open = document.getElementById("dcx-open"), panel = document.getElementById("dcx-panel");
  function set(v) { open.style.display = v ? "none" : "flex"; panel.hidden = !v; panel.style.display = v ? "flex" : "none"; try { localStorage.setItem("dcx-bar", v ? "1" : "0"); } catch (e) {} }
  var v = false; try { v = localStorage.getItem("dcx-bar") === "1"; } catch (e) {}
  set(v);
  open.addEventListener("click", function () { set(true); });
  document.getElementById("dcx-close").addEventListener("click", function () { set(false); });
})();
</script>
"""


def add_bar(out: Path, screens: list[dict]) -> None:
    n = len(screens)
    for i, b in enumerate(screens):
        path = out / b["file"]
        up = "../" * (len(Path(b["file"]).parts) - 1)
        rel = lambda f: up + f  # noqa: E731  屏幕文件路径都相对画布根目录
        hide = "pointer-events:none;opacity:.35"
        bar = BAR.replace("{prev}", html.escape(rel(screens[i - 1]["file"])) if i else "#") \
            .replace("{next}", html.escape(rel(screens[i + 1]["file"])) if i < n - 1 else "#") \
            .replace("{prev_style}", "" if i else hide).replace("{next_style}", "" if i < n - 1 else hide) \
            .replace("{index}", html.escape(rel("index.html"))).replace("{pos}", f"{i + 1}/{n}") \
            .replace("{title}", html.escape(b["title"]))
        src = path.read_text(encoding="utf-8")
        k = src.rfind("</body>")
        path.write_text(src[:k] + bar + src[k:] if k >= 0 else src + bar, encoding="utf-8")


CHROME = os.environ.get("CHROME_BIN", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def screenshots(out: Path, boards: list[dict], picks: list[tuple[str, str]], shots_dir: Path) -> list[str]:
    shots_dir.mkdir(parents=True, exist_ok=True)
    port = free_port()
    class Quiet(SimpleHTTPRequestHandler):
        def log_message(self, *args) -> None:  # 不刷访问日志
            pass

    handler = partial(Quiet, directory=str(out))
    srv = ThreadingHTTPServer(("127.0.0.1", port), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    by_file = {b["file"]: b for b in boards}
    if not picks:
        picks = [(b["file"], Path(b["file"]).name.removesuffix(".dc.html")) for b in boards[:4]]
    done = []
    try:
        for n, (f, name) in enumerate(picks, 1):
            b = by_file.get(f)
            if not b:
                print(f"跳过截图：画布里没有 {f}", file=sys.stderr)
                continue
            w = int(b["w"] or 1440) if not b["fill"] else 1440
            h = int(b["h"] or 900)
            dest = shots_dir / f"{n:02d}-{name}.png"
            r = subprocess.run(
                [CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
                 f"--window-size={w},{h}", "--virtual-time-budget=8000", f"--screenshot={dest}",
                 f"http://127.0.0.1:{port}/{f}"],
                capture_output=True, text=True, timeout=120)
            if not dest.is_file():
                print(f"截图失败 {f}：{(r.stderr or r.stdout).strip()[-400:]}", file=sys.stderr)
                continue
            done.append(str(dest))
    finally:
        srv.shutdown()  # 截完立刻关掉临时服务
    return done


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("src", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--title", help="首页标题，默认用画布名")
    ap.add_argument("--shots", type=Path, help="截图目录")
    ap.add_argument("--shot", action="append", default=[], help="文件.dc.html=名字，可写多次")
    a = ap.parse_args()

    project = a.src / "project"
    runtime = a.src / "artifact-type" / "dc-runtime.js"
    if not (project / "canvas.json").is_file():
        fail(f"{project}/canvas.json 不存在：先用 Artifact read 把画布的 project/canvas.json 读下来")
    if not runtime.is_file():
        fail(f"{runtime} 不存在：先用 Artifact read 把画布的 artifact-type/dc-runtime.js 读下来")
    canvas = json.loads((project / "canvas.json").read_text(encoding="utf-8"))
    boards = boards_of(canvas, project)
    if not boards:
        fail("画布里没有找到任何 .dc.html 屏幕文件")
    for ds in canvas.get("designSystems") or []:
        ns = ds.get("namespace")
        if ns and not (project / "ds" / ns).is_dir():
            fail(f"缺设计系统文件 project/ds/{ns}/：把画布里 project/ds/{ns}/ 下的文件都 read 下来")

    out = a.out.resolve()
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(project, out, ignore=shutil.ignore_patterns(".*"))
    dirs = {(out / b["file"]).parent for b in boards} | {p.parent for p in out.rglob("*.dc.html")}
    for d in dirs:
        shutil.copyfile(runtime, d / "support.js")
    title = a.title or canvas.get("title") or "设计稿"
    screens = [b for b in boards if not b["component"]] or boards

    # 先截图（这时屏幕上还没有工具条），再加工具条和首页、打包
    shots = []
    if a.shots:
        if not Path(CHROME).exists():
            fail(f"找不到 Chrome：{CHROME}（设 CHROME_BIN 指向 Chrome 可执行文件）")
        picks = []
        for s in a.shot:
            f, _, name = s.partition("=")
            picks.append((f, (name or Path(f).name.removesuffix(".dc.html")).replace(" ", "-").replace("/", "-")))
        shots = screenshots(out, screens if not picks else boards, picks, a.shots)

    add_bar(out, screens)
    write_index(out, title, screens)

    zip_path = out.with_suffix(".zip")
    zip_path.unlink(missing_ok=True)
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
        for p in sorted(out.rglob("*")):
            if p.is_file() and p.name != "canvas.json":
                z.write(p, p.relative_to(out).as_posix())

    print(json.dumps({"dir": str(out), "zip": str(zip_path),
                      "boards": [{"file": b["file"], "title": b["title"]} for b in screens],
                      "screenshots": shots}, ensure_ascii=False))


if __name__ == "__main__":
    main()
