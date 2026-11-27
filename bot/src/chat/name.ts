// 给人看的聊天平台名。单独一个文件：看板和部署前检查要用，但不能因此去连聊天平台。
const CHAT = (process.env.CHAT ?? "slack").toLowerCase();
const isLark = CHAT === "lark" || process.env.FEISHU_DOMAIN === "lark";
export const CHAT_NAME = CHAT === "feishu" || CHAT === "lark" ? (isLark ? "Lark" : "飞书") : "Slack";
