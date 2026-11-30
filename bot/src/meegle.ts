// Meegle 回写：看板上「往后排」确认后，要写进 Meegle 的评论和设计排期放进 meegle-ops/ 队列，
// 机器人马上在后台起一个 Claude（claude -p，只给回写用到的 Meegle 工具，白名单见 claude.ts）照着写；每次轮询（30 秒）发现队列没清空会再起。
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, openSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { childEnv, writebackArgs } from "./claude";
import { BASE, fillPrompt } from "./store";

const HOME = homedir();
const CLAUDE = process.env.CLAUDE_BIN ?? join(HOME, ".local/bin/claude");
/** 回写规则跟着机器人一起部署（bot/prompts/），定时任务版本可以照抄这份 */
const PROMPT_FILE = fileURLToPath(new URL("../prompts/meegle-writeback.md", import.meta.url));
const LOG = join(HOME, "Library/Logs/prd-review-meegle.log");

export const MEEGLE_OPS = join(BASE, "meegle-ops");
export const MEEGLE_RESULTS = join(MEEGLE_OPS, "results");
export const MEEGLE_RESULTS_DONE = join(MEEGLE_RESULTS, "done");
for (const d of [MEEGLE_OPS, join(MEEGLE_OPS, "running"), join(MEEGLE_OPS, "done"), MEEGLE_RESULTS, MEEGLE_RESULTS_DONE]) mkdirSync(d, { recursive: true });

let child: ChildProcess | undefined;
let again = false;

/** 队列里有待写的就起一个 Claude 把它们全写完；已经在跑就等它跑完再看一次 */
export function kickMeegle() {
  const queued = readdirSync(MEEGLE_OPS).filter((f) => f.endsWith(".json"));
  if (!queued.length) return;
  if (child) {
    again = true;
    return;
  }
  let body: string;
  try {
    const filled = fillPrompt(readFileSync(PROMPT_FILE, "utf8").replace(/^---[\s\S]*?---\s*/, ""));
    body = filled.text;
    if (filled.missing.length) console.warn("[meegle] config.env 还没配：", filled.missing.join("、"));
  } catch {
    console.error("[meegle] 找不到回写规则", PROMPT_FILE);
    return;
  }
  const log = openSync(LOG, "a");
  console.log(`[meegle] 起 Meegle 回写，队列 ${queued.length} 个`);
  child = spawn(CLAUDE, writebackArgs(body), {
    cwd: BASE,
    stdio: ["ignore", log, log],
    env: childEnv(),
    detached: true,
  });
  child.unref();
  const done = (why: string) => {
    console.log(`[meegle] 回写结束：${why}`);
    child = undefined;
    if (again) {
      again = false;
      setTimeout(kickMeegle, 3_000);
    }
  };
  child.on("exit", (code) => done(`退出码 ${code}`));
  child.on("error", (err) => done(String(err)));
}
