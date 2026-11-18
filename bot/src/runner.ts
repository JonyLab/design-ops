// 出稿助手：队列里一有任务就在后台起 Claude（claude -p，自动权限模式）立刻出稿（网页端在 Claude Design 里出），不用等定时任务。
// 每个任务单独一个 Claude，最多同时 DRAFT_PARALLEL 个（默认 3）；同一需求的任务共用一个 worktree，按顺序来。
// 领任务靠把 draft-jobs/<id>.json 挪进 running/（谁先挪走算谁的），定时任务 ai-draft-runner 留着兜底。
// 子进程单独一个进程组（detached），机器人重启、重新部署不会把正在出的稿打断。
// 前提：bun 有「完全磁盘访问权限」，否则读不了 ~/Documents 下的设计系统仓库，这时什么都不做，交给定时任务。
// 2026-11-18 起默认关闭：网页端出稿要用 Claude Design（Artifact 工具），它只在 Claude 应用里有，
// launchd 起的命令行 claude 没有。出稿全交给应用里的定时任务 ai-draft-runner；DRAFT_SPAWN=1 可重新打开。
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, openSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BASE, DESIGN_REPO, DRAFT_ROOT, JOBS, JOBS_RUNNING } from "./store";

const HOME = homedir();
const CLAUDE = process.env.CLAUDE_BIN ?? join(HOME, ".local/bin/claude");
const PROMPT_FILE = join(HOME, ".claude/scheduled-tasks/ai-draft-runner/SKILL.md");
/** 出稿 Claude 能读写的目录：设计系统仓库和它旁边的出稿 worktree */
const PROJECTS = DRAFT_ROOT;
const DESIGN_OPS_DIR = process.env.DESIGN_OPS_DIR ?? join(PROJECTS, "design-ops");
const LOG = join(HOME, "Library/Logs/prd-review-runner.log");
const MAX = Number(process.env.DRAFT_PARALLEL ?? 3);
const SPAWN = process.env.DRAFT_SPAWN === "1";
/** 给子进程的环境：去掉聊天平台的 token 和密钥，出稿 / 预审的 Claude 用不到，也不该看到 */
export function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(SLACK|FEISHU)_|TOKEN|SECRET/i.test(k)) delete env[k];
  return env;
}

/** 本机器人起的、还在跑的出稿：任务 id → 需求编号 */
const children = new Map<string, string>();
/** 刚起、还没来得及挪进 running/ 的任务，避免同一个任务起两次 */
const starting = new Map<string, number>();
let warned = false;

function canReadDocuments(): boolean {
  try {
    readdirSync(DESIGN_REPO);
    return true;
  } catch {
    return false;
  }
}
type JobHead = { id: string; work_item_id: string; created_at: string };
function readJobs(dir: string): JobHead[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        const j = JSON.parse(readFileSync(join(dir, f), "utf8"));
        return [{ id: f.slice(0, -5), work_item_id: String(j.work_item_id), created_at: String(j.created_at ?? "") }];
      } catch {
        return [];
      }
    });
}
/** running/ 里 2 小时内动过的任务（别的进程、定时任务、重启前起的）也算在跑 */
function busyNeeds(): Set<string> {
  const busy = new Set(children.values());
  for (const j of readJobs(JOBS_RUNNING))
    if (Date.now() - statSync(join(JOBS_RUNNING, `${j.id}.json`)).mtimeMs < 120 * 60_000) busy.add(j.work_item_id);
  return busy;
}
/** 正在出的任务数：running/ 里的加上本机器人刚起、还没挪进去的 */
function runningCount(): number {
  return new Set([...readJobs(JOBS_RUNNING).map((j) => j.id), ...children.keys()]).size;
}

export function runnerStatus(): "running" | "ready" | "no_access" {
  if (children.size) return "running";
  if (!SPAWN) return "no_access";
  return canReadDocuments() ? "ready" : "no_access";
}

export function kickRunner(why: string) {
  for (const [id, t] of starting) if (Date.now() - t > 120_000) starting.delete(id);
  const queue = readJobs(JOBS)
    .filter((j) => !starting.has(j.id))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (!queue.length) return;
  if (!SPAWN) {
    if (!warned) console.log("[runner] 出稿交给 Claude 应用里的定时任务（每 10 分钟；机器人起的 claude 没有 Claude Design 工具）");
    warned = true;
    return;
  }
  if (!canReadDocuments()) {
    if (!warned) console.log("[runner] bun 没有完全磁盘访问权限，出稿交给定时任务（每 10 分钟）");
    warned = true;
    return;
  }
  warned = false;
  const busy = busyNeeds();
  for (const j of queue) {
    if (runningCount() >= MAX) break;
    if (busy.has(j.work_item_id)) continue;
    busy.add(j.work_item_id);
    start(j, why);
  }
}

function start(j: JobHead, why: string) {
  const body = readFileSync(PROMPT_FILE, "utf8").replace(/^---[\s\S]*?---\s*/, "");
  const prompt =
    `【这次只出任务 ${j.id}，和别的出稿同时在跑】\n` +
    `第 0 步不看也不写 runner.lock：直接把 draft-jobs/${j.id}.json 挪到 draft-jobs/running/；文件已经不在说明被别人领走了，直接结束。` +
    `只做这一个任务，做完不要再领别的。每张 Claude Design 画布只属于一个需求，不要碰别的需求的画布；` +
    `旧稿子补分享页要起 vp dev 时一定用空闲端口（别的出稿可能也开着预览）。\n\n` +
    body;
  const log = openSync(LOG, "a");
  console.log(`[runner] 起出稿助手：${j.id}（${why}），同时在跑 ${children.size + 1} 个`);
  starting.set(j.id, Date.now());
  const child: ChildProcess = spawn(
    CLAUDE,
    ["-p", prompt, "--permission-mode", "auto", "--add-dir", PROJECTS, "--add-dir", BASE],
    { cwd: DESIGN_OPS_DIR, stdio: ["ignore", log, log], env: childEnv(), detached: true },
  );
  child.unref();
  children.set(j.id, j.work_item_id);
  const done = () => {
    children.delete(j.id);
    starting.delete(j.id);
    setTimeout(() => kickRunner("接着跑队列"), 5_000);
  };
  child.on("exit", (code) => {
    console.log(`[runner] ${j.id} 结束，退出码 ${code}`);
    done();
  });
  child.on("error", (err) => {
    console.error(`[runner] ${j.id} 起不来`, err);
    done();
  });
  // 挪进 running/ 之后就不再算「刚起」
  setTimeout(() => {
    if (existsSync(join(JOBS_RUNNING, `${j.id}.json`))) starting.delete(j.id);
  }, 60_000);
}

// ---- 单条需求马上预审：点「一键出稿」「重新预审」时不等每 30 分钟一轮的定时预审 ----
const REVIEW_PROMPT = join(HOME, ".claude/scheduled-tasks/prd-review-shadow/SKILL.md");
const REVIEW_LOCK = join(BASE, "run.lock");
const REVIEW_LOG = join(HOME, "Library/Logs/prd-review-review.log");
let reviewChild: ChildProcess | undefined;
const reviewQueue = new Set<string>();

/**
 * 只预审这一条需求（state.json 里已写好 force_review）。定时预审正在跑（run.lock 未过期）时不起，交给那一轮；
 * 有一个单条预审在跑时排队，跑完接着起。返回给人看的一句话。
 */
export function kickReview(wid: string): string {
  if (!canReadDocuments()) return "定时预审（30 分钟内）会重跑这条";
  if (existsSync(REVIEW_LOCK) && Date.now() - statSync(REVIEW_LOCK).mtimeMs < 40 * 60_000 && !reviewChild)
    return "定时预审正在跑，这一轮跑完（通常 10～20 分钟）就会重跑这条";
  reviewQueue.add(wid);
  if (reviewChild) return "前面还有一条在预审，排在它后面，马上接着跑";
  startReview();
  return "已马上开始单独预审这条，大约 10 分钟出结果";
}
function startReview() {
  const wid = [...reviewQueue][0];
  if (!wid) return;
  reviewQueue.delete(wid);
  const body = readFileSync(REVIEW_PROMPT, "utf8").replace(/^---[\s\S]*?---\s*/, "");
  const prompt =
    `【这次是设计师手动触发的单条预审，只处理需求 ${wid}】\n` +
    `state.json 里这条已经标了 force_review。第 1 步不用查 Meegle 候选列表，候选只有这一条（Meegle 信息、PRD 链接照常按这条的编号去读）；` +
    `第 0 步加锁、第 0.5 步回填答复、第 4～6 步写结果、更新状态和台账都照常做；第 5.5 步的周文档本次只更新、不新建。其余需求一律不动。\n\n` +
    body;
  const log = openSync(REVIEW_LOG, "a");
  console.log(`[review] 单条预审 ${wid}`);
  reviewChild = spawn(
    CLAUDE,
    ["-p", prompt, "--permission-mode", "auto", "--add-dir", PROJECTS, "--add-dir", BASE],
    { cwd: DESIGN_REPO, stdio: ["ignore", log, log], env: childEnv(), detached: true },
  );
  reviewChild.unref();
  reviewChild.on("exit", (code) => {
    console.log(`[review] ${wid} 结束，退出码 ${code}`);
    reviewChild = undefined;
    setTimeout(startReview, 3_000);
  });
  reviewChild.on("error", (err) => {
    console.error("[review] 起不来", err);
    reviewChild = undefined;
  });
}

/** 盯着任务队列，有新任务马上起出稿助手（看板、Slack 按钮写进来的都算） */
export function watchJobs() {
  let t: ReturnType<typeof setTimeout> | undefined;
  watch(JOBS, () => {
    clearTimeout(t);
    t = setTimeout(() => kickRunner("队列有新任务"), 1_500);
  });
  kickRunner("机器人启动");
}
