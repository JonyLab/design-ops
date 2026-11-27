// 离线回放出稿：每份真实出稿结果重新过质检，列出重出意见，找出摘要里埋着的「要设计师处理」。
// 不联网（链接一律当能打开）。  bun sim/replay-drafts.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkDraft } from "../src/draft-check";
import { BASE } from "../src/store";
import type { State } from "../src/types";

globalThis.fetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
const s: State = JSON.parse(readFileSync(join(BASE, "bot-state.json"), "utf8"));
/** 出稿助手写在摘要里、其实是要人处理的事 */
const OPS = /没传上|没能|读不了|要设计师|失败|还原|拦住|没更新|手动|权限/;

for (const [id, d] of Object.entries(s.drafts ?? {})) {
  const j = d.job, r = d.result;
  if (j.work_item_id.startsWith("test-")) continue;
  const problems = r ? await checkDraft(j, r) : ["（没有结果）"];
  const ops = (r?.summary ?? "").split(/(?<=[。；])/).filter((x) => OPS.test(x));
  console.log(`${id}  ${j.req_name.slice(0, 16)}  ${d.status}${j.feedback ? "  重出" : ""}${j.mode === "share" ? "  share" : ""}`);
  if (j.feedback) console.log(`   意见：${j.feedback.replace(/\s+/g, " ").slice(0, 140)}`);
  for (const p of problems) console.log(`   ⚠ 质检：${p}`);
  for (const o of ops) console.log(`   🧰 摘要里的事：${o.trim().slice(0, 120)}`);
}
