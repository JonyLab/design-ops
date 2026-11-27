// 部署前检查：把看板页面渲染一遍，逐段解析页面里的脚本。
// 看板的前端脚本写在 TS 模板字符串里，tsc 查不出里面的语法错误（例如 "\n" 被转成真换行），一错整个工作台的按钮都失灵。
//   bun sim/check-board.ts    通过退出码 0，否则打印出错的段并退出 1
import { boardHtml } from "../src/board";

let bad = 0;
for (const [showTest, mask] of [[false, false], [true, false], [false, true]] as const) {
  const html = boardHtml(showTest, mask);
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  scripts.forEach((code, i) => {
    try {
      new Function(code);
    } catch (e) {
      bad++;
      const line = Number(String((e as Error).stack).match(/<anonymous>:(\d+)/)?.[1] ?? 0);
      console.error(`看板脚本第 ${i} 段（showTest=${showTest} mask=${mask}）语法错误：${(e as Error).message}${line ? `\n  附近：${code.split("\n").slice(Math.max(0, line - 3), line).join("\n  ")}` : ""}`);
    }
  });
}
if (bad) process.exit(1);
console.log("看板脚本检查通过");
