// 文件读写：机器人状态、定时任务的 state.json、台账（lark-cli）、周报事件。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { State } from "./types";

export const BASE = process.env.PRD_REVIEW_DIR ?? join(homedir(), "Documents/prd-review-shadow");
export const OUTBOX = join(BASE, "outbox");
export const OUTBOX_DONE = join(OUTBOX, "done");
export const REPLIES = join(BASE, "replies");
export const JOBS = join(BASE, "draft-jobs");
export const JOBS_RUNNING = join(JOBS, "running");
export const JOBS_DONE = join(JOBS, "done");
export const RESULTS = join(BASE, "draft-results");
export const RESULTS_DONE = join(RESULTS, "done");
export const STATE_FILE = join(BASE, "bot-state.json");
export const SHADOW_STATE = join(BASE, "state.json");
export const RUN_LOCK = join(BASE, "run.lock");
export const EVENTS = join(BASE, "events.jsonl");
/** 设计系统 / 前端代码仓库（预审规则 prd-review skill 也在这里），见 config.example.env */
export const DESIGN_REPO = process.env.DESIGN_REPO ?? join(homedir(), "Projects/design-system");
/** 出稿 worktree 放在设计系统仓库旁边，不放 /tmp（会被清掉） */
export const DRAFT_ROOT = process.env.DRAFT_ROOT ?? dirname(DESIGN_REPO);
/** Meegle 需求链接模板，{id} 换成需求编号，例如 https://project.feishu.cn/<空间>/story/detail/{id} */
const MEEGLE_STORY_URL = process.env.MEEGLE_STORY_URL ?? "";
export function meegleUrl(id: string): string | undefined {
  return MEEGLE_STORY_URL && /^\d+$/.test(id) ? MEEGLE_STORY_URL.replace("{id}", id) : undefined;
}

for (const d of [OUTBOX, OUTBOX_DONE, REPLIES, JOBS, JOBS_RUNNING, JOBS_DONE, RESULTS, RESULTS_DONE]) mkdirSync(d, { recursive: true });

export function writeJsonAtomic(path: string, data: unknown) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, path);
}

export function loadState(): State {
  const s: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { requests: {} };
  s.requests ??= {};
  s.reviews ??= {};
  s.drafts ??= {};
  s.errors ??= {};
  s.pending_patches ??= [];
  return s;
}
export function saveState(s: State) {
  writeJsonAtomic(STATE_FILE, s);
}

export const now = () => new Date().toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });
/** 202611171530 这种，用在文件名和 id 里 */
export const stamp = () => {
  const d = new Date(Date.now() + 8 * 3600_000).toISOString();
  return d.slice(0, 19).replace(/[-T:]/g, "");
};
export const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const isTest = (id: string) => id.startsWith("test-");

// ---- 定时任务的 state.json ----
type ShadowState = {
  items: Record<string, Record<string, unknown>>;
  ledger?: { base_token: string; table: string; url?: string };
};
export function readShadow(): ShadowState | null {
  if (!existsSync(SHADOW_STATE)) return null;
  return JSON.parse(readFileSync(SHADOW_STATE, "utf8")) as ShadowState;
}
function locked(): boolean {
  if (!existsSync(RUN_LOCK)) return false;
  return Date.now() - statSync(RUN_LOCK).mtimeMs < 40 * 60_000;
}
/** 改 state.json 里一条需求。定时任务在跑（有 run.lock）时先排队，下次轮询再写。测试需求不写。 */
export function patchShadow(s: State, work_item_id: string, patch: Record<string, unknown>) {
  if (isTest(work_item_id)) return "test";
  s.pending_patches!.push({ work_item_id, patch, at: new Date().toISOString() });
  return flushPatches(s) ? "written" : "queued";
}
export function flushPatches(s: State): boolean {
  if (!s.pending_patches?.length) return true;
  if (locked()) return false;
  const shadow = readShadow();
  if (!shadow) return false;
  for (const p of s.pending_patches) {
    const item = (shadow.items[p.work_item_id] ??= {});
    for (const [k, v] of Object.entries(p.patch)) {
      if (v === null) delete item[k];
      else item[k] = v;
    }
  }
  writeJsonAtomic(SHADOW_STATE, shadow);
  s.pending_patches = [];
  return true;
}

// ---- 周报事件：定时任务写周报时读 events.jsonl 里本周的条目 ----
export function logEvent(e: Record<string, unknown>) {
  appendFileSync(EVENTS, `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`);
}

// ---- 台账（飞书多维表格），写法同定时任务第 5.5 步 ----
export async function ledgerUpdate(work_item_id: string, fields: Record<string, unknown>, fallbackRecord?: string) {
  const shadow = readShadow();
  const ledger = shadow?.ledger;
  const record = (shadow?.items[work_item_id]?.ledger_record_id as string | undefined) ?? fallbackRecord;
  if (!ledger || !record) return `台账没有这条需求的行，未同步`;
  const args = [
    "base", "+record-upsert", "--as", "user",
    "--base-token", ledger.base_token, "--table-id", ledger.table,
    "--record-id", record, "--json", JSON.stringify(fields),
  ];
  const { out, err, code } = await new Promise<{ out: string; err: string; code: number }>((resolve) =>
    execFile("lark-cli", args, { timeout: 60_000 }, (e, stdout, stderr) =>
      resolve({ out: String(stdout), err: String(stderr), code: e ? 1 : 0 }),
    ),
  );
  if (code !== 0 || /"ok"\s*:\s*false|"code"\s*:\s*[1-9]/.test(out)) {
    console.error(`[ledger] ${work_item_id} 写入失败`, out.slice(0, 500), err.slice(0, 500));
    throw new Error(`台账写入失败：${(err || out).slice(0, 200)}`);
  }
  return "ok";
}
