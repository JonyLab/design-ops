// 模拟工作台：用本分支的看板代码、一份拷出来的运行数据起一个不连聊天平台的看板，改界面时自己看效果。
//   PRD_REVIEW_DIR=<数据副本> BOARD_PORT=4327 bun sim/board.ts
// 一定要指到副本：看板上的按钮在这里只返回「模拟」，但个别读接口也可能顺手写状态。
import { BASE } from "../src/store";
import { startBoard } from "../src/board";

if (!process.env.PRD_REVIEW_DIR || /prd-review-shadow\/?$/.test(BASE)) {
  console.error("PRD_REVIEW_DIR 要指到运行数据的副本，不能是线上数据目录");
  process.exit(1);
}
const sim = (what: string) => `模拟工作台：「${what}」不会真的执行`;
startBoard({
  permalink: async () => undefined,
  nudgePreview: async () => ({ to: "（模拟）产品", text: "（模拟）催一下的话术" }),
  resendPreview: async () => ({ to: "（模拟）产品", text: "（模拟）重新发给产品" }),
  sendPmPreview: async () => ({ to: "（模拟）产品", text: "（模拟）发给产品" }),
  draftPlan: async () => ({ legacy: false, pages: [{ name: "（模拟）页面", how: "Claude Design", variants: 1 }], blocked: [], skip: [], noDev: [] }),
  searchPeople: async () => [],
  run: async (act) => sim(act),
});
console.log(`模拟工作台 http://localhost:${process.env.BOARD_PORT ?? 4317}  数据：${BASE}`);
