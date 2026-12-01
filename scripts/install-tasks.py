#!/usr/bin/env python3
"""用 config.env 把定时任务模板（scheduled-task/*.md）填好，装进 Claude 应用。

    python3 scripts/install-tasks.py           只看：每个任务会填哪些、还缺哪些配置（不写任何文件）
    python3 scripts/install-tasks.py --write   写进去：应用里已有的任务直接更新（原文件先备份），
                                               还没建的生成到 build/tasks/<任务>.md，建任务时粘贴
    python3 scripts/install-tasks.py --back    反过来：把应用里的任务拷回模板，你的配置值换回占位
                                               （scripts/backup-task.sh 用它，改了任务想提交时跑）

按 config.env 的 TRACKER 自动选择 prd-review-shadow 模板：
- meegle（默认）/ none → scheduled-task/prd-review-shadow.md
- github               → scheduled-task/adapters/prd-review-github.md
- linear               → scheduled-task/adapters/prd-review-linear.md
- local-md             → scheduled-task/adapters/prd-review-local-md.md

模板里的占位和路径换成什么，看下面的 PLACEHOLDERS / PATHS；新加占位就在这里加一行，再在 config.example.env 加说明。
"""
import datetime as dt
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMPLATES = ROOT / "scheduled-task"
APP = Path(os.environ.get("TASKS_DIR", str(Path.home() / ".claude" / "scheduled-tasks"))).expanduser()
OUT = Path(os.environ.get("OUT_DIR", str(ROOT / "build" / "tasks"))).expanduser()
TASKS = ["prd-review-shadow", "ai-draft-runner", "ds-backlog-weekly"]
LIGHTWEIGHT_TRACKERS = {"github", "linear", "local-md"}
# 不填也能跑的（占位原样留着，任务里写了没有时怎么办）
OPTIONAL = {"BUSINESS_LINES", "DESIGN_SAMPLE_CANVAS_URL", "FIGMA_LIBRARY_FILEKEY"}

# 模板里的占位 → config.env 的配置项
PLACEHOLDERS = [
    ("<project_key>", "MEEGLE_PROJECT_KEY"),
    ("<你的飞书 open_id>", "DESIGNER_OPEN_ID"),
    ("<业务线 A> / <业务线 B>", "BUSINESS_LINES"),
    ("<你的设计系统 Artifact 链接>", "DESIGN_SYSTEM_URL"),
    ("<参照样板画布链接>", "DESIGN_SAMPLE_CANVAS_URL"),
    ("<Claude Design 里 Design 类型的 type_url>", "DESIGN_TYPE_URL"),
    ("<你的 Figma 组件库 fileKey>", "FIGMA_LIBRARY_FILEKEY"),
    ("<github-repo>", "GITHUB_REPO"),
    ("<github-design-label>", "GITHUB_DESIGN_LABEL"),
    ("<linear-team>", "LINEAR_TEAM"),
    ("<linear-design-label>", "LINEAR_DESIGN_LABEL"),
    ("<tracker-story-url>", "TRACKER_STORY_URL"),
    ("<prd-dir>", "PRD_DIR"),
]
# 模板里写的示例路径 → 本机实际路径（长的在前，先换子目录）
PATHS = [
    ("~/Projects/design-system/.claude/skills/design-system", "DS_SKILL_DIR"),
    ("~/Projects/design-system", "DESIGN_REPO"),
    ("~/Projects/design-ops", "@ROOT"),
]
EXTRA_KEYS = {"TRACKER", "DOCS", "LEDGER"}


def template_for(task: str, tracker: str) -> Path:
    if task == "prd-review-shadow" and tracker in LIGHTWEIGHT_TRACKERS:
        return TEMPLATES / "adapters" / f"prd-review-{tracker}.md"
    return TEMPLATES / f"{task}.md"


def load_config() -> dict:
    cfg = Path(os.environ.get("CONFIG_FILE", str(ROOT / "config.env"))).expanduser()
    if not cfg.exists():
        sys.exit("还没有 config.env：先 cp config.example.env config.env 并填好")
    # 交给 shell 解析，$HOME 这类写法和机器人读到的一样
    out = subprocess.run(["/bin/zsh", "-c", f'set -a; source "{cfg}"; env -0'], capture_output=True, check=True).stdout
    env = dict(x.split("=", 1) for x in out.decode().split("\0") if "=" in x)
    want = {v for _, v in PLACEHOLDERS} | {v for _, v in PATHS} | EXTRA_KEYS
    res = {k: v for k, v in env.items() if k in want and v.strip()}
    tracker = res.get("TRACKER", "meegle").lower()
    res["TRACKER"] = tracker
    if tracker == "github":
        res.setdefault("GITHUB_DESIGN_LABEL", "design-review")
        if res.get("GITHUB_REPO") and not res.get("TRACKER_STORY_URL"):
            res["TRACKER_STORY_URL"] = f"https://github.com/{res['GITHUB_REPO']}/issues/{{id}}"
    elif tracker == "linear":
        res.setdefault("LINEAR_DESIGN_LABEL", "Design Review")
    if res.get("PRD_DIR"):
        res["PRD_DIR"] = tilde(os.path.expanduser(res["PRD_DIR"]))
    return res


def tilde(p: str) -> str:
    home = str(Path.home())
    p = p.rstrip("/")
    return "~" + p[len(home):] if p == home or p.startswith(home + "/") else p


def path_values(cfg: dict) -> list:
    vals = []
    for sample, key in PATHS:
        v = str(ROOT) if key == "@ROOT" else cfg.get(key)
        if v:
            vals.append((sample, tilde(os.path.expanduser(v))))
    return vals


def render(text: str, cfg: dict):
    filled, missing = [], []
    tracker = cfg.get("TRACKER", "meegle")
    for ph, key in PLACEHOLDERS:
        if ph not in text:
            continue
        if cfg.get(key):
            text = text.replace(ph, cfg[key])
            filled.append(key)
        elif key == "PRD_DIR" and tracker in {"github", "linear"}:
            # github / linear 模式下 PRD_DIR 可选：未配置时留空，任务会直接读 Issue 正文
            text = text.replace(ph, "")
        else:
            missing.append(key)
    for sample, real in path_values(cfg):
        if sample != real and sample in text:
            text = text.replace(sample, real)
    return text, filled, missing


def unrender(text: str, cfg: dict) -> str:
    """应用里的任务 → 模板：配置值换回占位，本机路径换回示例路径"""
    for sample, real in path_values(cfg):  # 长路径在前，子目录先换
        if sample != real:
            text = text.replace(real, sample)
    for ph, key in sorted(PLACEHOLDERS, key=lambda x: -len(cfg.get(x[1], ""))):
        v = cfg.get(key, "")
        if len(v) >= 4:  # 太短的值容易误伤正文
            text = text.replace(v, ph)
    return text


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode not in ("", "--write", "--back"):
        sys.exit(__doc__)
    cfg = load_config()
    tracker = cfg.get("TRACKER", "meegle")
    lightweight = tracker in LIGHTWEIGHT_TRACKERS
    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    bad = 0
    for t in TASKS:
        live = APP / t / "SKILL.md"
        tpl = template_for(t, tracker)
        if mode == "--back":
            if not live.exists():
                print(f"· {t}：应用里没有这个任务，跳过")
                continue
            new = unrender(live.read_text(), cfg)
            changed = new != tpl.read_text()
            tpl.write_text(new)
            print(f"{'✓' if changed else '·'} {t}（{tpl.relative_to(ROOT)}）：{'已拷回模板' if changed else '和模板一样'}")
            continue
        text, filled, missing = render(tpl.read_text(), cfg)
        where = f"应用里的任务 {live}" if live.exists() else f"还没建（生成到 {OUT / (t + '.md')}，建任务时粘贴）"
        need = [k for k in missing if k not in OPTIONAL]
        # 轻量模式只跑 PRD 预审时，Claude Design 的 ai-draft-runner 可选，不阻断生成
        optional_task = lightweight and t == "ai-draft-runner" and bool(need)
        src_hint = f"（模板 {tpl.relative_to(ROOT)}）" if tpl.parent.name == "adapters" else ""
        icon = "·" if optional_task else ("✗" if need else "✓")
        print(f"{icon} {t}{src_hint} → {where}")
        if filled:
            print(f"    填好：{'、'.join(filled)}")
        if optional_task:
            print(f"    可选（暂不跑 AI 出稿可忽略）：还缺 {'、'.join(need)}")
        elif need:
            bad += 1
            print(f"    还缺：{'、'.join(need)}（在 config.env 里填）")
        if len(missing) > len(need):
            print(f"    可选没填：{'、'.join(k for k in missing if k in OPTIONAL)}")
        if mode != "--write" or optional_task:
            continue
        if live.exists():
            if live.read_text() == text:
                print("    和应用里的一样，不用改")
                continue
            backup = live.with_name(f"SKILL.md.bak-{stamp}")
            backup.write_text(live.read_text())
            live.write_text(text)
            print(f"    已更新（原文件备份为 {backup.name}）")
        else:
            OUT.mkdir(parents=True, exist_ok=True)
            (OUT / f"{t}.md").write_text(text)
            print(f"    已生成：在 Claude 应用侧边栏「已计划」新建任务 {t}，内容粘贴这个文件（第一行 --- 到第二个 --- 之间是名字和说明）")
    if mode == "" and not bad:
        print("\n看着没问题就加 --write 写进去。")
    sys.exit(1 if bad and mode != "--back" else 0)


if __name__ == "__main__":
    main()
