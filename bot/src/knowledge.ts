// Tog 的知识库：设计师亲自答过的问题。被转来的问题设计师答一次，存进来，下次同类问题设计 agent 直接照答。
// 每条一行，记在数据目录 agent-knowledge.jsonl。分两种范围：只适用于某条需求，或通用（所有需求都适用）。
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE } from "./store";

export const KNOWLEDGE_LOG = join(BASE, "agent-knowledge.jsonl");
/** 通用条目的需求编号（和设计 agent 的「没指定需求」同一个值） */
export const KB_GENERAL = "general";

export type Knowledge = {
  id: string;
  at: string;
  /** 适用的需求编号；通用的写 general */
  wid: string;
  question: string;
  answer: string;
  by: string;
  /** 从哪次问答来的（agent-qa.jsonl 的 id） */
  qa?: string;
};

export function addKnowledge(k: Omit<Knowledge, "id" | "at">): Knowledge {
  const e: Knowledge = { id: randomUUID().slice(0, 8), at: new Date().toISOString(), ...k };
  appendFileSync(KNOWLEDGE_LOG, `${JSON.stringify(e)}\n`);
  return e;
}

/** 新的在前 */
export function readKnowledge(): Knowledge[] {
  if (!existsSync(KNOWLEDGE_LOG)) return [];
  return readFileSync(KNOWLEDGE_LOG, "utf8")
    .split("\n")
    .flatMap((l) => {
      try {
        return l ? [JSON.parse(l) as Knowledge] : [];
      } catch {
        return [];
      }
    })
    .reverse();
}

const line = (k: Knowledge) => `- ${k.at.slice(0, 10)} · 问：${k.question.replace(/\s+/g, " ").slice(0, 200)}\n  设计师答：${k.answer.replace(/\s+/g, " ").slice(0, 600)}`;

/** 给设计 agent 的材料：这条需求的 + 通用的 */
export function knowledgeSection(wid: string, all = readKnowledge()): string[] {
  const own = wid === KB_GENERAL ? [] : all.filter((k) => k.wid === wid);
  const general = all.filter((k) => k.wid === KB_GENERAL).slice(0, 60);
  const out = ["", "## 设计师答过的（知识库，新的在前；设计师亲口定的，同类问题照这个答）", ""];
  if (!own.length && !general.length) return [...out, "- 还没有"];
  if (own.length) out.push("### 这条需求", "", ...own.slice(0, 30).map(line), "");
  if (general.length) out.push("### 通用", "", ...general.map(line));
  return out;
}

/** 需求索引里每条需求附上最近几条 */
export function knowledgeBrief(wid: string, all = readKnowledge()): string[] {
  const own = all.filter((k) => k.wid === wid).slice(0, 5);
  return own.length ? ["- 设计师答过：", ...own.map((k) => `  - ${k.at.slice(0, 10)} · ${k.question.replace(/\s+/g, " ").slice(0, 80)} → ${k.answer.replace(/\s+/g, " ").slice(0, 160)}`)] : [];
}
