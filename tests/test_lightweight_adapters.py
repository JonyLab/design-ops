#!/usr/bin/env python3
"""轻量适配层自动化测试：覆盖 prd_text.py、tracker-discover.py、install-tasks.py 和 check-setup.sh。"""
import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
EXAMPLES_PRDS = ROOT / "examples" / "prds"


def write_executable(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


class PrdTextTests(unittest.TestCase):
    def test_local_markdown_snapshot_and_diff(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "data"
            prd = tmp_path / "sample.md"
            prd.write_text("# 标题\n\n第一段说明。\n\n第二段。\n", encoding="utf-8")
            env = {**os.environ, "PRD_REVIEW_DIR": str(data_dir)}

            r1 = subprocess.run(
                ["python3", str(SCRIPTS / "prd_text.py"), "snapshot", "ENG-101", str(prd)],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            d1 = json.loads(r1.stdout)
            self.assertEqual(len(d1["revision_id"]), 12)
            self.assertIsNone(d1["previous"])
            self.assertTrue(Path(d1["path"]).is_file())

            # 未修改时 revision_id 保持确定性一致
            r1_again = subprocess.run(
                ["python3", str(SCRIPTS / "prd_text.py"), "snapshot", "ENG-101", str(prd)],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            d1_again = json.loads(r1_again.stdout)
            self.assertEqual(d1_again["revision_id"], d1["revision_id"])

            # 修改 PRD 后产出新 revision 和 previous
            prd.write_text("# 标题\n\n第一段改成需要审批复核。\n\n第二段。\n", encoding="utf-8")
            r2 = subprocess.run(
                ["python3", str(SCRIPTS / "prd_text.py"), "snapshot", "ENG-101", str(prd)],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            d2 = json.loads(r2.stdout)
            self.assertNotEqual(d2["revision_id"], d1["revision_id"])
            self.assertEqual(d2["previous"], d1["path"])

            rd = subprocess.run(
                ["python3", str(SCRIPTS / "prd_text.py"), "diff", d1["path"], d2["path"]],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            diff_out = json.loads(rd.stdout)
            self.assertEqual(diff_out["changed"], 1)
            self.assertFalse(diff_out["truncated"])
            self.assertIn("审批复核", diff_out["blocks"][0]["new"])

    def test_github_issue_snapshot_uses_gh_readonly(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            bin_dir = tmp_path / "bin"
            bin_dir.mkdir()
            write_executable(
                bin_dir / "gh",
                "#!/bin/sh\n"
                "cat <<'EOF'\n"
                '{"title":"积分后台","body":"## 背景\\n支持客服调整积分","updatedAt":"2026-12-01T00:00:00Z","url":"https://github.com/acme/app/issues/42"}\n'
                "EOF\n",
            )
            env = {
                **os.environ,
                "PRD_REVIEW_DIR": str(tmp_path / "data"),
                "PATH": f"{bin_dir}:{os.environ['PATH']}",
            }
            r = subprocess.run(
                ["python3", str(SCRIPTS / "prd_text.py"), "snapshot", "42", "https://github.com/acme/app/issues/42"],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            out = json.loads(r.stdout)
            self.assertEqual(len(out["revision_id"]), 12)
            text = Path(out["path"]).read_text(encoding="utf-8")
            self.assertIn("# 积分后台", text)
            self.assertIn("支持客服调整积分", text)


class TrackerDiscoverTests(unittest.TestCase):
    def test_local_md_discovers_sample_fixture_and_skips_done(self):
        r = subprocess.run(
            ["python3", str(SCRIPTS / "tracker-discover.py"), "local-md", "--prd-dir", str(EXAMPLES_PRDS)],
            capture_output=True,
            text=True,
            check=True,
        )
        items = json.loads(r.stdout)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["work_item_id"], "member-points")
        self.assertEqual(items[0]["pm_name"], "林产品")
        self.assertEqual(items[0]["prd_kind"], "local-md")
        self.assertTrue(Path(items[0]["prd_source"]).is_file())

        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            (d / "README.md").write_text("# Ignore me\n", encoding="utf-8")
            (d / "_template.md").write_text("# Ignore template\n", encoding="utf-8")
            (d / "archived.md").write_text("---\nid: old-1\nstatus: done\n---\n# Old\n", encoding="utf-8")
            (d / "plain-feature.md").write_text("# 优惠券发放\n\n正文内容\n", encoding="utf-8")
            r2 = subprocess.run(
                ["python3", str(SCRIPTS / "tracker-discover.py"), "local-md", "--prd-dir", str(d)],
                capture_output=True,
                text=True,
                check=True,
            )
            found = json.loads(r2.stdout)
            self.assertEqual([x["work_item_id"] for x in found], ["plain-feature"])
            self.assertEqual(found[0]["name"], "优惠券发放")

    def test_github_discover_resolves_prd_path_and_blocks_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            bin_dir = tmp_path / "bin"
            bin_dir.mkdir()
            prd_dir = tmp_path / "prds"
            prd_dir.mkdir()
            (prd_dir / "points.md").write_text("# 积分 PRD\n", encoding="utf-8")
            (tmp_path / "secret.md").write_text("TOP SECRET\n", encoding="utf-8")

            issues = [
                {
                    "number": 42,
                    "title": "会员积分后台",
                    "body": "PRD: points.md\nPM: 林产品\npm_email: pm@example.com\n",
                    "author": {"login": "linpm", "name": "Lin"},
                    "assignees": [],
                    "labels": [{"name": "design-review"}],
                    "url": "https://github.com/acme/app/issues/42",
                    "updatedAt": "2026-12-01T10:00:00Z",
                },
                {
                    "number": 43,
                    "title": "路径穿越测试",
                    "body": "PRD: ../secret.md\n直接使用正文",
                    "author": {"login": "bob"},
                    "assignees": [],
                    "labels": [{"name": "design-review"}],
                    "url": "https://github.com/acme/app/issues/43",
                    "updatedAt": "2026-12-01T11:00:00Z",
                },
            ]
            write_executable(
                bin_dir / "gh",
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                f"print(json.dumps({json.dumps(issues, ensure_ascii=False)}))\n",
            )
            env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}"}
            r = subprocess.run(
                [
                    "python3",
                    str(SCRIPTS / "tracker-discover.py"),
                    "github",
                    "--repo",
                    "acme/app",
                    "--label",
                    "design-review",
                    "--prd-dir",
                    str(prd_dir),
                ],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            out = json.loads(r.stdout)
            self.assertEqual(len(out), 2)
            # #42 解析到 prd_dir 内的本地文件
            self.assertEqual(out[0]["prd_kind"], "local-md")
            self.assertEqual(Path(out[0]["prd_source"]).resolve(), (prd_dir / "points.md").resolve())
            self.assertEqual(out[0]["pm_email"], "pm@example.com")
            # #43 拒绝 ../secret.md 路径穿越，安全回退到 github-issue
            self.assertEqual(out[1]["prd_kind"], "github-issue")
            self.assertEqual(out[1]["prd_source"], "gh:acme/app#43")

    def test_render_pm_doc_includes_confirmation_warning(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            review_file = tmp_path / "review.json"
            out_md = tmp_path / "pm-doc.md"
            review_file.write_text(
                json.dumps(
                    {
                        "kind": "review",
                        "id": "42-202612011000",
                        "work_item_id": "42",
                        "req_name": "会员积分后台",
                        "reviewed_at": "2026-12-01 10:00",
                        "one_liner": "运营后台新增客服积分查询与手动调积分。",
                        "p0": [{"short": "调积分复核", "detail": "涉及资金需确认审批"}],
                        "pages": [{"name": "手动调积分", "cell": "设计深度介入", "reason": "涉及资产变更"}],
                        "schedule": "未提供迭代，未算截止日",
                        "links": {"meegle": "https://github.com/acme/app/issues/42", "prd": "examples/prds/member-points-prd.md"},
                        "pm_request": {
                            "questions": [
                                {
                                    "short": "调积分复核",
                                    "question": "手动补发或扣减积分是否需要第二人审批？",
                                    "options": ["超过上限需审批", "全部需审批", "提交即生效"],
                                    "suggest": "超过上限需审批",
                                }
                            ]
                        },
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            subprocess.run(
                ["python3", str(SCRIPTS / "tracker-discover.py"), "render-pm-doc", "--review", str(review_file), "--out", str(out_md)],
                check=True,
                capture_output=True,
                text=True,
            )
            md = out_md.read_text(encoding="utf-8")
            self.assertIn("待设计师核对确认", md)
            self.assertIn("不会自动发送", md)
            self.assertIn("调积分复核", md)
            self.assertIn("需要设计稿", md)


class InstallTasksTests(unittest.TestCase):
    def _run_install(self, cfg_text: str, extra_args=None):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg = tmp_path / "config.env"
            cfg.write_text(cfg_text, encoding="utf-8")
            out_dir = tmp_path / "out"
            tasks_dir = tmp_path / "tasks"
            env = {
                **os.environ,
                "CONFIG_FILE": str(cfg),
                "OUT_DIR": str(out_dir),
                "TASKS_DIR": str(tasks_dir),
            }
            proc = subprocess.run(
                ["python3", str(SCRIPTS / "install-tasks.py"), *(extra_args or [])],
                capture_output=True,
                text=True,
                env=env,
            )
            rendered = (out_dir / "prd-review-shadow.md").read_text(encoding="utf-8") if (out_dir / "prd-review-shadow.md").exists() else ""
            return proc, rendered

    def test_github_mode_renders_without_feishu_or_meegle(self):
        cfg = (
            "CHAT=none\n"
            "TRACKER=github\n"
            "DOCS=local-md\n"
            "LEDGER=none\n"
            f"DESIGN_REPO={ROOT}\n"
            "GITHUB_REPO=acme/web-app\n"
            "GITHUB_DESIGN_LABEL=ux-review\n"
        )
        proc, rendered = self._run_install(cfg, ["--write"])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("acme/web-app", rendered)
        self.assertIn("ux-review", rendered)
        self.assertNotIn("<github-repo>", rendered)
        self.assertNotIn("<prd-dir>", rendered)
        self.assertNotIn("lark-cli docs", rendered)
        self.assertNotIn("lark-cli base", rendered)

    def test_linear_mode_renders_without_feishu_or_meegle(self):
        cfg = (
            "CHAT=none\n"
            "TRACKER=linear\n"
            "DOCS=local-md\n"
            "LEDGER=none\n"
            f"DESIGN_REPO={ROOT}\n"
            "LINEAR_TEAM=DES\n"
            'LINEAR_DESIGN_LABEL="Design Sync"\n'
            "TRACKER_STORY_URL=https://linear.app/acme/issue/{id}\n"
        )
        proc, rendered = self._run_install(cfg, ["--write"])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("DES", rendered)
        self.assertIn("Design Sync", rendered)
        self.assertIn("https://linear.app/acme/issue/{id}", rendered)
        self.assertNotIn("<linear-team>", rendered)

    def test_local_md_mode_renders_sample_dir(self):
        cfg = (
            "CHAT=none\n"
            "TRACKER=local-md\n"
            "DOCS=local-md\n"
            "LEDGER=none\n"
            f"DESIGN_REPO={ROOT}\n"
            f"PRD_DIR={EXAMPLES_PRDS}\n"
        )
        proc, rendered = self._run_install(cfg, ["--write"])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("tracker-discover.py local-md", rendered)
        self.assertNotIn("<prd-dir>", rendered)

    def test_meegle_default_still_requires_meegle_and_feishu_vars(self):
        cfg = f"CHAT=slack\nTRACKER=meegle\nDESIGN_REPO={ROOT}\n"
        proc, _ = self._run_install(cfg)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("MEEGLE_PROJECT_KEY", proc.stdout)
        self.assertIn("DESIGNER_OPEN_ID", proc.stdout)


class CheckSetupTests(unittest.TestCase):
    def _run_check(self, cfg_text: str, mock_bins: dict[str, str] | None = None, create_task: str | None = None):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_home = tmp_path / "home"
            fake_home.mkdir()
            design_repo = tmp_path / "design-system"
            (design_repo / ".claude" / "skills" / "prd-review").mkdir(parents=True)
            (design_repo / ".claude" / "skills" / "prd-review" / "SKILL.md").write_text("# skill\n", encoding="utf-8")

            bin_dir = tmp_path / "bin"
            bin_dir.mkdir()
            write_executable(bin_dir / "bun", "#!/bin/sh\nexit 0\n")
            write_executable(bin_dir / "claude", "#!/bin/sh\nif [ \"$1\" = \"mcp\" ]; then echo \"linear: Connected\"; fi\nexit 0\n")
            for name, body in (mock_bins or {}).items():
                write_executable(bin_dir / name, body)

            cfg = tmp_path / "config.env"
            cfg.write_text(cfg_text.replace("__DESIGN_REPO__", str(design_repo)), encoding="utf-8")
            tasks_dir = fake_home / ".claude" / "scheduled-tasks"
            if create_task is not None:
                tdir = tasks_dir / "prd-review-shadow"
                tdir.mkdir(parents=True)
                (tdir / "SKILL.md").write_text(create_task, encoding="utf-8")

            # 只保留基础系统路径 + mock bin，避免受本机已装 lark-cli / gh 干扰
            env = {
                "HOME": str(fake_home),
                "USER": os.environ.get("USER", "tester"),
                "PATH": f"{bin_dir}:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
                "CONFIG_FILE": str(cfg),
                "TASKS_DIR": str(tasks_dir),
                "CLAUDE_BIN": str(bin_dir / "claude"),
                "PRD_REVIEW_DIR": str(tmp_path / "data"),
            }
            return subprocess.run(
                ["/bin/zsh", str(SCRIPTS / "check-setup.sh")],
                capture_output=True,
                text=True,
                env=env,
            )

    def test_default_meegle_mode_flags_feishu_and_meegle_blockers(self):
        cfg = "CHAT=slack\nDESIGNER_EMAIL=u@example.com\nDESIGN_REPO=__DESIGN_REPO__\n"
        proc = self._run_check(cfg)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("MEEGLE_PROJECT_KEY 没填", proc.stdout)
        self.assertIn("DESIGNER_OPEN_ID 没填", proc.stdout)
        self.assertIn("lark-cli", proc.stdout)

    def test_local_md_mode_skips_lark_and_meegle_checks(self):
        cfg = (
            "CHAT=none\n"
            "TRACKER=local-md\n"
            "DOCS=local-md\n"
            "LEDGER=none\n"
            "DESIGN_REPO=__DESIGN_REPO__\n"
            f"PRD_DIR={EXAMPLES_PRDS}\n"
        )
        proc = self._run_check(cfg, create_task="# rendered local-md task\n")
        self.assertNotIn("MEEGLE_PROJECT_KEY", proc.stdout)
        self.assertNotIn("DESIGNER_OPEN_ID 没填", proc.stdout)
        self.assertNotIn("找不到 lark-cli", proc.stdout)
        self.assertNotIn("lark-cli 没登录", proc.stdout)
        self.assertIn("TRACKER = local-md", proc.stdout)
        self.assertIn("发现 1 份 Markdown PRD", proc.stdout)
        self.assertIn("DOCS = local-md", proc.stdout)

    def test_github_mode_checks_gh_auth_not_lark(self):
        cfg = (
            "CHAT=none\n"
            "TRACKER=github\n"
            "DOCS=local-md\n"
            "LEDGER=none\n"
            "DESIGN_REPO=__DESIGN_REPO__\n"
            "GITHUB_REPO=acme/app\n"
        )
        # gh 已登录
        ok_proc = self._run_check(
            cfg,
            mock_bins={"gh": "#!/bin/sh\nexit 0\n"},
            create_task="# rendered github task for acme/app\n",
        )
        self.assertNotIn("MEEGLE_PROJECT_KEY", ok_proc.stdout)
        self.assertNotIn("找不到 lark-cli", ok_proc.stdout)
        self.assertIn("gh 已登录", ok_proc.stdout)
        self.assertIn("https://github.com/acme/app/issues/{id}", ok_proc.stdout)

        # gh 未登录时精准提示 gh auth login
        bad_proc = self._run_check(
            cfg,
            mock_bins={"gh": "#!/bin/sh\nexit 1\n"},
            create_task="# rendered github task\n",
        )
        self.assertIn("gh 没登录", bad_proc.stdout)
        self.assertIn("gh auth login", bad_proc.stdout)

    def test_linear_mode_checks_linear_mcp_not_lark(self):
        cfg = (
            "CHAT=none\n"
            "TRACKER=linear\n"
            "DOCS=local-md\n"
            "LEDGER=none\n"
            "DESIGN_REPO=__DESIGN_REPO__\n"
            "LINEAR_TEAM=ENG\n"
            "TRACKER_STORY_URL=https://linear.app/acme/issue/{id}\n"
        )
        proc = self._run_check(cfg, create_task="# rendered linear task\n")
        self.assertNotIn("MEEGLE_PROJECT_KEY", proc.stdout)
        self.assertNotIn("找不到 lark-cli", proc.stdout)
        self.assertIn("Linear MCP（linear）已连上", proc.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
