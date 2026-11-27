// 出稿结果里「要设计师处理的事」（demo 没传上、临时文件没还原……）和设计内容分开：
// 新结果由出稿助手写进 owner_todo；旧结果从 summary 里按句挑出来。卡片和私信把它单独标出来，摘要只留设计内容。
import type { DraftResult } from "./types";

/** 只认明确是「运维 / 要人动手」的句子，宁可漏、不误伤设计描述 */
const OPS = /要设计师处理|没传上去|没能还原|读不了 ?~\/Documents|被 macOS 拦|git checkout|CLAUDE\.local\.md/;

export function splitSummary(r: DraftResult | undefined): { summary: string; todo: string[] } {
  const raw = (r?.summary ?? "").trim();
  if (r?.owner_todo?.length) return { summary: raw, todo: r.owner_todo };
  const parts = raw.split(/(?<=[。；])\s*/).filter(Boolean);
  const todo = parts.filter((p) => OPS.test(p)).map((p) => p.replace(/[；。]$/, ""));
  if (!todo.length) return { summary: raw, todo: [] };
  return { summary: parts.filter((p) => !OPS.test(p)).join("").trim(), todo };
}
