// 按 CHAT 选聊天平台：slack（默认）或 feishu。要接别的平台（钉钉、企业微信…），照 slack.ts / feishu.ts 实现 Messenger 再加一行。
import { createFeishu } from "./feishu";
import type { Messenger } from "./model";
import { createSlack } from "./slack";

const CHAT = (process.env.CHAT ?? "slack").toLowerCase();

function create(): Messenger {
  if (CHAT === "feishu" || CHAT === "lark") return createFeishu();
  if (CHAT === "slack") return createSlack();
  throw new Error(`不认识的 CHAT=${CHAT}，可选 slack、feishu`);
}

export const chat = create();
export * from "./model";
