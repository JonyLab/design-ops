// Meegle 同步：看板顶栏点「刷新」时，在后台起一个 Claude（claude -p，只读 Meegle，白名单见 claude.ts）
// 拉当前节点、迭代、设计排期、「UI/UX 设计」是否完成，结果写进 meegle-sync/，机器人读回来再写 state.json。
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { childEnv, syncArgs } from "./claude";
import { BASE, fillPrompt, stamp } from "./store";
import type { ProjectInfo } from "./types";

const HOME = homedir();
const CLAUDE = process.env.CLAUDE_BIN ?? join(HOME, ".local/bin/claude");
const PROMPT_FILE = fileURLToPath(new URL("../prompts/meegle-sync.md", import.meta.url));
const LOG = join(HOME, "Library/Logs/prd-review-meegle.log");
const DIR = join(BASE, "meegle-sync");
mkdirSync(join(DIR, "done"), { recursive: true });

export type SyncItem = { wid: string; mid: string; watch_done: boolean };
export type SyncResult = {
  finished_at?: string;
  items?: Record<string, { meegle_nodes?: { name: string; since?: string }[]; iteration?: string | null; iterations?: string[]; my?: { start: string; end: string } | null; design_done?: boolean; project?: { id: string; name: string } | null }>;
  /** 需求关联到的 Meegle 项目，按项目编号 */
  projects?: Record<string, ProjectInfo>;
  /** 你担任角色的项目编号（第 4.6 步查到的全部） */
  my_projects?: string[];
  errors?: Record<string, string>;
};

let child: ChildProcess | undefined;
let startedAt: number | undefined;
let last: { at: string; ok: number; failed: number; error?: string } | undefined;

export function syncStatus() {
  return { running: !!child, started_at: startedAt ? new Date(startedAt).toISOString() : undefined, last };
}

/** 起一次同步；已经在跑就不重复起。结果交给 apply */
export function kickSync(items: SyncItem[], apply: (r: SyncResult) => Promise<void>): string {
  if (child) return "正在同步，稍等一下";
  if (!items.length) return "没有需要同步的需求";
  let body: string;
  try {
    const filled = fillPrompt(readFileSync(PROMPT_FILE, "utf8").replace(/^---[\s\S]*?---\s*/, ""));
    body = filled.text;
    if (filled.missing.length) console.warn("[sync] config.env 还没配：", filled.missing.join("、"));
  } catch {
    throw new Error("找不到同步规则");
  }
  const out = join(DIR, `result-${stamp()}.json`);
  const prompt = `要同步的需求：${JSON.stringify(items)}\n结果文件路径：${out}\n\n${body}`;
  const log = openSync(LOG, "a");
  console.log(`[sync] 起 Meegle 同步，${items.length} 条`);
  startedAt = Date.now();
  child = spawn(CLAUDE, syncArgs(prompt), {
    cwd: BASE,
    stdio: ["ignore", log, log],
    env: childEnv(),
    detached: true,
  });
  child.unref();
  const timer = setTimeout(() => child?.kill(), 10 * 60_000);
  const done = async (why: string) => {
    clearTimeout(timer);
    console.log(`[sync] 结束：${why}`);
    child = undefined;
    startedAt = undefined;
    if (!existsSync(out)) {
      last = { at: new Date().toISOString(), ok: 0, failed: items.length, error: "没拿到结果（Meegle 读失败或超时）" };
      return;
    }
    try {
      const r = JSON.parse(readFileSync(out, "utf8")) as SyncResult;
      renameSync(out, join(DIR, "done", out.split("/").pop()!));
      await apply(r);
      last = { at: new Date().toISOString(), ok: Object.keys(r.items ?? {}).length, failed: Object.keys(r.errors ?? {}).length };
    } catch (err) {
      last = { at: new Date().toISOString(), ok: 0, failed: items.length, error: String(err) };
    }
  };
  child.on("exit", (code) => void done(`退出码 ${code}`));
  child.on("error", (err) => void done(String(err)));
  return `开始同步 ${items.length} 条，大约 1～3 分钟`;
}
