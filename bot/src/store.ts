// 文件读写：机器人状态、定时任务的 state.json、周报事件。台账在 ledger.ts。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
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
/** 需求从哪来：meegle（默认，飞书项目）、github、linear、local-md 或 none */
export const TRACKER = (process.env.TRACKER ?? "meegle").toLowerCase();
/** 需求平台在看板上的标签名 */
export function trackerLabel(tracker = TRACKER): string {
  switch (tracker) {
    case "github":
      return "GitHub";
    case "linear":
      return "Linear";
    case "meegle":
      return "Meegle";
    default:
      return "需求";
  }
}
/** 需求链接模板，{id} 换成需求编号；TRACKER=github 且设了 GITHUB_REPO 时自动推导 */
const GITHUB_REPO = (process.env.GITHUB_REPO ?? "").trim();
const TRACKER_STORY_URL =
  process.env.TRACKER_STORY_URL ??
  process.env.MEEGLE_STORY_URL ??
  (TRACKER === "github" && GITHUB_REPO ? `https://github.com/${GITHUB_REPO}/issues/{id}` : "");
/** 按当前需求来源校验编号并拼出外链（测试数据 test- 不拼链接） */
export function trackerUrl(id: string, tracker = TRACKER, tpl = TRACKER_STORY_URL): string | undefined {
  if (!tpl || !id || id.startsWith("test-")) return undefined;
  if (tracker === "meegle") return /^\d+$/.test(id) ? tpl.replace("{id}", id) : undefined;
  if (tracker === "github") {
    const m = id.match(/^(?:gh-)?(\d+)$/i);
    return m ? tpl.replace("{id}", m[1]) : undefined;
  }
  if (tracker === "linear") return /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(id) ? tpl.replace("{id}", id) : undefined;
  return /^[A-Za-z0-9._-]+$/.test(id) ? tpl.replace("{id}", id) : undefined;
}
export function meegleUrl(id: string): string | undefined {
  return trackerUrl(id);
}
/** 机器人起的 Claude 用的提示词（bot/prompts/）里，这些占位从 config.env 读，不用改仓库里的文件 */
const PROMPT_VARS: Record<string, string | undefined> = {
  "<project_key>": process.env.MEEGLE_PROJECT_KEY,
  "<个人需求的模板 id>": process.env.MEEGLE_PERSONAL_TEMPLATE,
  "<关联项目字段 key>": process.env.MEEGLE_FIELD_LINKED_PROJECT,
  "<项目工作项类型 key>": process.env.MEEGLE_PROJECT_TYPE,
  "<项目概况字段 key>": process.env.MEEGLE_PROJECT_FIELDS
    ? JSON.stringify(process.env.MEEGLE_PROJECT_FIELDS.split(",").map((x) => x.trim()).filter(Boolean))
    : undefined,
};
/** 把提示词里的占位换成配置值；没配的原样留着（提示词里写了没配时怎么办），并返回缺了哪些 */
export function fillPrompt(text: string): { text: string; missing: string[] } {
  const missing: string[] = [];
  for (const [k, v] of Object.entries(PROMPT_VARS)) {
    if (!text.includes(k)) continue;
    if (v) text = text.replaceAll(k, v);
    else missing.push(k);
  }
  return { text, missing };
}
/** 项目链接模板，{id} 换成项目编号，例如 https://project.feishu.cn/<空间>/pro/detail/{id}；不填就不显示链接 */
const TRACKER_PROJECT_URL = process.env.TRACKER_PROJECT_URL ?? "";
export function meegleProjectUrl(id: string): string | undefined {
  return TRACKER_PROJECT_URL && /^\d+$/.test(id) ? TRACKER_PROJECT_URL.replace("{id}", id) : undefined;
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

