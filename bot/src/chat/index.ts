// 按 CHAT 选聊天平台：slack（默认）、feishu，或 none（不建机器人，只用本机看板）。要接别的平台（钉钉、企业微信…），照 slack.ts / feishu.ts 实现 Messenger 再加一行。
import { createFeishu } from "./feishu";
import { createNone } from "./none";
import type { Messenger } from "./model";
import { createSlack } from "./slack";

const CHAT = (process.env.CHAT ?? "slack").toLowerCase();

function create(): Messenger {
  if (CHAT === "feishu" || CHAT === "lark") return createFeishu();
  if (CHAT === "slack") return createSlack();
  if (CHAT === "none") return createNone();
  throw new Error(`不认识的 CHAT=${CHAT}，可选 slack、feishu、none（只用看板）`);
}

export const chat = create();
export * from "./model";
