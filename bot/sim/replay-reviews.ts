// 离线回放：把 bot-state 里真实的预审结果重新过一遍质检、渲染成「预审结果」消息，看质检和消息有没有毛病。
// 只读数据目录，不连聊天平台。  bun sim/replay-reviews.ts [--json] [--show <work_item_id>]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkReview } from "../src/review-check";
import { BASE } from "../src/store";
import { reviewBlocks } from "../src/ui";
import type { State } from "../src/types";
import { blockText, type Block } from "../src/chat/model";

const s: State = JSON.parse(readFileSync(join(BASE, "bot-state.json"), "utf8"));
const args = process.argv.slice(2);
const show = args.includes("--show") ? args[args.indexOf("--show") + 1] : undefined;

/** 把消息拍平成人眼看到的文字 */
const text = (blocks: Block[]): string[] => blocks.map(blockText).filter(Boolean);
/** 消息上的按钮，「⋯」里的带 ⋯ 前缀 */
const buttons = (blocks: Block[]): string[] =>
  blocks.flatMap((b) =>
    b.t === "actions" ? [...b.buttons.map((x) => x.text), ...(b.more?.options ?? []).map(([t]) => `⋯${t}`)] : b.t === "card" ? (b.links ?? []).map((x) => x.text) : [],
  );

const rows = [];
for (const [id, e] of Object.entries(s.reviews ?? {})) {
  const r = e.review;
  if (r.work_item_id.startsWith("test-")) continue;
  const req = e.pm_req_id ? s.requests?.[e.pm_req_id] : undefined;
  const draft = e.drafts?.length ? s.drafts?.[e.drafts[e.drafts.length - 1]] : undefined;
  let problems: string[] = [];
  let err = "";
  try { problems = checkReview(r, BASE); } catch (x) { err = String(x); }
  let blocks: Block[] = [];
  try { blocks = reviewBlocks(e, req, draft); } catch (x) { err += ` render:${x}`; }
  const words = text(blocks).join("\n");
  const row = {
    id, wid: r.work_item_id, name: r.req_name, type: r.prd_type, p0: r.p0.length, pages: r.pages.length,
    blocked: r.pages.filter((p) => p.blocked_by?.length).length,
    problems, stored: e.check_problems ?? [], blocks: blocks.length, chars: words.length, buttons: buttons(blocks), err,
  };
  rows.push(row);
  if (show && r.work_item_id === show) { console.log(words); console.log("\n按钮:", row.buttons.join(" / ")); }
}
if (args.includes("--json")) console.log(JSON.stringify(rows, null, 1));
else if (!show) for (const r of rows) console.log(`${r.wid} ${r.name.slice(0, 18).padEnd(18)} ${r.type} P0=${r.p0} 页=${r.pages}(卡${r.blocked}) 块=${r.blocks} 字=${r.chars} 质检=${r.problems.length}${r.err ? " ❌" + r.err : ""}\n   按钮: ${r.buttons.join(" / ")}${r.problems.length ? "\n   " + r.problems.join("\n   ") : ""}`);
