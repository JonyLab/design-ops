// 给人看的聊天平台名。单独一个文件：看板和部署前检查要用，但不能因此去连聊天平台。
const CHAT = (process.env.CHAT ?? "slack").toLowerCase();
const isLark = CHAT === "lark" || process.env.FEISHU_DOMAIN === "lark";
export const CHAT_NAME = CHAT === "feishu" || CHAT === "lark" ? (isLark ? "Lark" : "飞书") : CHAT === "none" ? "聊天" : "Slack";
/** 不建机器人、只用看板（CHAT=none） */
export const BOARD_ONLY = CHAT === "none";
/** 只用看板时，发给产品、收答复用你自己的 Slack（PM_CHANNEL=slack-as-me，见 asme.ts） */
export const PM_AS_ME = BOARD_ONLY && process.env.PM_CHANNEL === "slack-as-me";
