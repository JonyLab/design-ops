#!/usr/bin/env python3
"""从 Claude Design 画布生成「AI 设计稿」说明页（单文件 HTML，截图内嵌），不靠 AI 临场写，保证每版都有、结构一致。

    python3 scripts/build-share-page.py <画布文件目录> <截图目录> <输出.html> \
        --name 需求名 --version 5 --demo-url https://…/frame \
        [--summary 一句话本版改动] [--one-liner 需求一句话] [--link 预审详情=https://…] …

<画布文件目录>：Artifact read 画布时保存文件的目录（要有 project/canvas.json）。
<截图目录>：export-canvas.py --shots 的输出，文件名形如 01-<名字>.png；名字用画布文件名去掉 .dc.html。
内容全部来自画布：
  - 分区 = canvas.json notes 里 kind=title1 的大标题，按纵向位置把屏幕和批注归到最近的上方标题；
  - 每个分区：该区的屏幕截图（标题作图注）+ 该区的批注卡（蓝=方向取舍，橙=说明和假设；灰=设计系统，默认不放）；
  - 组件屏（被别的屏 dc-import 引用的）不单列。
截图转成 JPEG 压缩后 base64 内嵌（macOS sips），整页一般 2～3 MB。
"""
import argparse
import base64
import datetime as dt
import html
import json
import re
import subprocess
import tempfile
from pathlib import Path

FILL = {"blue": ("取舍", "#eef4ff", "#3b5bdb"), "orange": ("说明与假设", "#fff6ea", "#c2620a"),
        "gray": ("设计系统", "#f3f4f6", "#4b5563"), None: ("说明", "#f3f4f6", "#4b5563")}


def jpeg_b64(png: Path) -> str:
    with tempfile.TemporaryDirectory() as d:
        out = Path(d) / "x.jpg"
        r = subprocess.run(["sips", "-s", "format", "jpeg", "-s", "formatOptions", "72", "--resampleWidth", "1440",
                            str(png), "--out", str(out)], capture_output=True)
        data = out.read_bytes() if r.returncode == 0 and out.exists() else png.read_bytes()
        mime = "image/jpeg" if r.returncode == 0 else "image/png"
    return f"data:{mime};base64,{base64.b64encode(data).decode()}"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("canvas_dir"); ap.add_argument("shots_dir"); ap.add_argument("out")
    ap.add_argument("--name", required=True); ap.add_argument("--version", required=True)
    ap.add_argument("--demo-url", required=True)
    ap.add_argument("--summary", default=""); ap.add_argument("--one-liner", default="")
    ap.add_argument("--link", action="append", default=[], help="标签=地址，可多次")
    ap.add_argument("--design-notes", action="store_true", help="连灰色的设计系统批注一起放（默认不放）")
    a = ap.parse_args()

    proj = Path(a.canvas_dir) / "project"
    canvas = json.loads((proj / "canvas.json").read_text())
    boards = canvas.get("boards", {})
    used = set()
    for f in boards:
        p = proj / f
        if p.exists():
            used |= {m + ".dc.html" for m in re.findall(r'<dc-import[^>]*\bname="([^"]+)"', p.read_text())}
    order = [f for f in canvas.get("order", list(boards)) if f in boards and f not in used]

    shots = {}
    for p in sorted(Path(a.shots_dir).glob("*.png")):
        shots[re.sub(r"^\d+-", "", p.stem)] = p

    notes = canvas.get("notes", {})
    titles = sorted([n for n in notes.values() if n.get("kind") == "title1"], key=lambda n: n["y"])
    # 灰色批注是给设计自己看的设计系统 / 组件说明（组件名对产品研发是内部术语），说明页默认不放
    cards = [n for n in notes.values() if n.get("kind") != "title1" and n.get("text") and (a.design_notes or n.get("fill") != "gray")]

    def section_of(y: float) -> int:
        idx = 0
        for i, t in enumerate(titles):
            if t["y"] <= y + 1:
                idx = i
        return idx

    secs = [{"title": t["text"], "boards": [], "cards": []} for t in titles] or [{"title": "设计稿", "boards": [], "cards": []}]
    for f in order:
        secs[section_of(boards[f]["y"]) if titles else 0]["boards"].append(f)
    for c in sorted(cards, key=lambda n: (n["y"], n["x"])):
        secs[section_of(c["y"]) if titles else 0]["cards"].append(c)
    secs = [s for s in secs if s["boards"] or s["cards"]]
    for s in secs:  # 只有批注、没有屏幕的分区（比如放组件的区）对评审没意义的标题换掉
        if not s["boards"]:
            s["title"] = "设计系统与其他说明"
    e = html.escape
    now = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).strftime("%Y-%m-%d %H:%M")
    body = [f"<h1>{e(a.name)} · AI 设计稿</h1>",
            f'<p class="meta">更新于 {now} · 第 {e(a.version)} 版 · 设计预审自动出稿，供评审参考，不是最终稿</p>',
            f'<p class="demo"><a href="{e(a.demo_url)}">▶ 打开可操作 demo</a></p>',
            '<p class="meta">里面的按钮能点，数据是示例，不会真的提交。</p>']
    if a.one_liner:
        body.append(f"<p>{e(a.one_liner)}</p>")
    if a.summary:
        body.append(f"<p><b>本版：</b>{e(a.summary)}</p>")

    body.append("<h2>这次出了哪些屏</h2><table><thead><tr><th>分区</th><th>屏幕</th></tr></thead><tbody>")
    for s in secs:
        if s["boards"]:
            body.append(f"<tr><td>{e(s['title'])}</td><td>{'<br>'.join(e(boards[f].get('title', f)) for f in s['boards'])}</td></tr>")
    body.append("</tbody></table>")

    for s in secs:
        body.append(f"<h2>{e(s['title'])}</h2>")
        for c in s["cards"]:
            label, bg, fg = FILL.get(c.get("fill"), FILL[None])
            paras = "".join(f"<p>{e(p).replace(chr(10), '<br>')}</p>" for p in c["text"].split("\n\n"))
            body.append(f'<aside style="background:{bg};border-color:{fg}"><b style="color:{fg}">{label}</b>{paras}</aside>')
        for f in s["boards"]:
            key = f[: -len(".dc.html")]
            cap = boards[f].get("title", key)
            if key in shots:
                body.append(f'<figure><img src="{jpeg_b64(shots[key])}" alt="{e(cap)}"><figcaption>{e(cap)}</figcaption></figure>')

    if a.link:
        body.append("<h2>链接</h2><ul>")
        for l in a.link:
            k, _, v = l.partition("=")
            if v:
                body.append(f'<li><a href="{e(v)}">{e(k)}</a></li>')
        body.append("</ul>")

    css = """body{margin:0;background:#fff;color:#1f2328;font:15px/1.65 -apple-system,"PingFang SC","Helvetica Neue",sans-serif}
main{max-width:1080px;margin:0 auto;padding:32px 16px 64px}h1{font-size:24px;margin:0 0 8px}h2{font-size:18px;margin:36px 0 12px}
.meta{color:#6b7280;font-size:13px;margin:4px 0}.demo a{display:inline-block;margin:12px 0 4px;padding:8px 14px;border-radius:8px;background:#1f2328;color:#fff;text-decoration:none;font-weight:600}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{border-bottom:1px solid #e5e7eb;padding:8px;text-align:left;vertical-align:top}th{color:#6b7280;font-weight:500}
aside{border-left:3px solid;border-radius:6px;padding:10px 14px;margin:12px 0;font-size:14px}aside p{margin:6px 0}
figure{margin:16px 0}img{width:100%;border:1px solid #e5e7eb;border-radius:8px}figcaption{color:#6b7280;font-size:13px;margin-top:6px}
a{color:#2f5bd3}"""
    doc = (f'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
           f"<title>{e(a.name)} · AI 设计稿</title><style>{css}</style></head><body><main>{''.join(body)}</main></body></html>")
    Path(a.out).write_text(doc)
    print(json.dumps({"out": a.out, "bytes": len(doc), "sections": [s["title"] for s in secs],
                      "screens": sum(len(s["boards"]) for s in secs)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
