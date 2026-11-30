// 不接聊天平台（CHAT=none）：只用本机看板。
// - 发给你的通知：看板本身就是待办，这里只记一笔，不发。
// - 发给产品的问题、催一下：看板上确认时把文字复制到剪贴板，你自己用 Slack / 飞书发；这里记下「已发」。
//   设了 PM_CHANNEL=slack-as-me 就直接用你的 Slack 发（见 asme.ts）。
// - 产品的答复：产品回你以后，在看板「等产品回复」的卡片上点「记下答复」贴进去。
// - Tog 答问、聊天里的按钮和表单：没有。
// 想改回机器人：config.env 把 CHAT 改成 slack 或 feishu 重新部署，数据和流程都不变。
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { BASE } from "../store";
import type { Messenger, Msg, MsgRef } from "./model";
import { blockText } from "./model";
import { AS_ME, asMeText, replyAsMe, sendAsMe } from "../asme";

/** 用你的 Slack 发给别人（发给你自己的通知不发，看板就是待办） */
const DESIGNER = (process.env.DESIGNER_EMAIL ?? "").toLowerCase();
const toOther = (to: string) => AS_ME && to.includes("@") && to.toLowerCase() !== DESIGNER;

const LOG = join(BASE, "board-only-outbox.jsonl");
let seq = 0;
const ref = (to: string): MsgRef => ({ channel: to, ts: `${Date.now()}.${(seq++).toString().padStart(4, "0")}` });
function note(kind: string, to: string, text: string, extra: Record<string, unknown> = {}) {
  try {
    appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), kind, to, text: text.slice(0, 4000), ...extra })}\n`);
  } catch {}
}
const plain = (m: Msg) => [m.text, ...m.blocks.map(blockText)].filter(Boolean).join("\n");

export function createNone(): Messenger {
  return {
    name: "看板",
    // 没有平台账号：用邮箱当身份，流程照常走
    async userByEmail(email) {
      return email ? { id: email, name: email.split("@")[0] } : undefined;
    },
    async userEmail(id) {
      return id.includes("@") ? id.toLowerCase() : undefined;
    },
    async listPeople() {
      return [];
    },
    async dm(userId) {
      return userId;
    },
    async post(to, m, thread) {
      if (toOther(to)) {
        const r = await sendAsMe(to, asMeText(plain(m)));
        note("sent-as-me", to, plain(m), { ref: r });
        return r;
      }
      const r = ref(to);
      note("post", to, plain(m), { ref: r, ...(thread ? { thread } : {}) });
      return r;
    },
    async update(r, m) {
      note("update", r.channel, plain(m), { ref: r });
    },
    async reply(r, text) {
      // 发出去的私信（会话 id 不是邮箱）：接着在这段私信里说
      if (AS_ME && !r.channel.includes("@")) await replyAsMe(r, text);
      note("reply", r.channel, text, { ref: r });
    },
    async sendText(to, text) {
      if (toOther(to)) await sendAsMe(to, asMeText(text));
      note("text", to, text);
    },
    async uploadImages(to, files, comment) {
      note("images", to, comment, { files });
    },
    async permalink() {
      return undefined;
    },
    async openForm() {
      throw new Error("只用看板时没有聊天表单，请在看板上操作");
    },
    onAction() {},
    onSubmit() {},
    onMessage() {},
    async setStatus() {},
    async start() {
      console.log("[chat] 只用看板（CHAT=none）：不连聊天平台，发给产品的话在看板上复制后自己发");
    },
  };
}
