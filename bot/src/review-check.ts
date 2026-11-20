// 预审结果质检：私信设计之前，先按 prd-review 规则里能机器检查的部分查一遍报告和结果文件。
// 只查「写没写、对不对得上」，不判断内容好坏。机器人和考题脚本（scripts/prd-eval.py）共用。
//
// 命令行：bun src/review-check.ts <报告.md> [预审结果.json]   输出 {"problems": [...]}
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Review } from "./types";

/** checklist 的 18 项，给人看时写名称、编号放括号里 */
const NAMES: Record<string, string> = {
  U1: "谁在用", U2: "量级", U3: "端到端任务流程",
  R1: "提交前复核或预览", R2: "复核审批", R3: "权限", R4: "原因、可改范围、新旧对比",
  F1: "成功后去哪里", F2: "失败怎么提示", F3: "异步与部分失败",
  C1: "正文有、原型缺", C2: "原型有、正文未定义", C3: "矛盾与悬空引用", C4: "与设计规范冲突",
  L1: "能否判断优先级", L2: "处理结果能否追溯", L3: "积压提醒", V1: "后端校验能否前移",
};
const CODES = Object.keys(NAMES);
const label = (code: string) => (NAMES[code] ? `「${NAMES[code]}」（${code}）` : code);

/** 会让「发给产品」「按答复出稿」漏项的问题：P0、页面对不上。消息里会提醒先核对 */
export const isRisky = (p: string) => /P0|页|分流/.test(p);
const CELLS = ["设计深度介入", "设计降级处理", "设计轻介入", "设计不介入", "待定"];
const TYPES = ["操作型", "混合型", "技术方案型"];

/** 按 `## 标题` 切段；key 是标题文字 */
function sections(md: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = md.split(/^## +/m).slice(1);
  for (const p of parts) {
    const nl = p.indexOf("\n");
    out.set(p.slice(0, nl).trim(), p.slice(nl + 1));
  }
  return out;
}
function find(secs: Map<string, string>, re: RegExp): string | undefined {
  for (const [k, v] of secs) if (re.test(k)) return v;
  return undefined;
}
/** 表格数据行（去掉表头和分隔行），每行拆成格子 */
function rows(text: string): string[][] {
  const lines = text.split("\n").filter((l) => l.trim().startsWith("|"));
  return lines
    .slice(2)
    .filter((l) => !/^\|[\s|:-]+\|?$/.test(l.trim()))
    .map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
}
/** 「### P0」到下一个 ### 之间 */
function sub(text: string, re: RegExp): string | undefined {
  const parts = text.split(/^### +/m);
  for (const p of parts) if (re.test(p.split("\n")[0])) return p;
  return undefined;
}

export function checkReport(md: string, prdType?: string, review?: Review): string[] {
  const problems: string[] = [];
  const secs = sections(md);
  const type = prdType ?? review?.prd_type ?? (md.match(/PRD 类型[:：]\s*(\S+型)/)?.[1] ?? "");

  if (!TYPES.includes(type)) problems.push(`PRD 类型「${type || "没写"}」不是操作型 / 混合型 / 技术方案型之一`);

  if (type === "技术方案型") {
    for (const [name, re] of [["需求速览", /需求速览/], ["结论", /^结论/], ["先补操作层的 P0", /P0/], ["候选页面", /候选页面/]] as const)
      if (!find(secs, re)) problems.push(`技术方案型报告缺「${name}」一节`);
    if (review && review.p0.length !== 1) problems.push(`技术方案型只应有 1 条 P0（先补操作层说明），这次有 ${review.p0.length} 条`);
    return problems;
  }

  for (const name of ["需求速览", "结论", "页面分流", "缺口清单", "预审明细", "出稿说明"])
    if (!find(secs, new RegExp(`^${name}`))) problems.push(`报告缺「${name}」一节`);

  // 18 项逐项检查
  const detail = find(secs, /^预审明细/);
  if (detail) {
    const rs = rows(detail);
    const seen = new Set(rs.map((r) => r[0]));
    const missing = CODES.filter((c) => !seen.has(c));
    if (missing.length) problems.push(`18 项检查漏了 ${missing.length} 项：${missing.map(label).join("、")}`);
    // 只有按检索词查的 U、R、F、L 类要写搜过什么；C 类是对照原型 / 规范，V1 是逐条列规则，判 ❌ 本身就是找到了东西
    for (const r of rs)
      if (/^[URFL]\d/.test(r[0] ?? "") && r[2]?.includes("❌") && !(r[3] ?? "").includes("搜过"))
        problems.push(`${label(r[0])}判成「PRD 没写」，但没说明搜过哪些词（规则要求先全文检索再下结论）`);
  }

  // P0 表：每条要带检查项编号，条数要和结论、结果文件对得上
  const gaps = find(secs, /^缺口清单/);
  const p0Text = gaps && sub(gaps, /^P0/);
  const p0Rows = p0Text ? rows(p0Text) : [];
  for (const r of p0Rows)
    if (!CODES.some((c) => (r[1] ?? "").includes(c)) && !/操作层/.test(r[1] ?? ""))
      problems.push(`P0「${(r[2] ?? "").slice(0, 30)}」没标属于 18 项检查里的哪一项`);
  const concl = find(secs, /^结论/);
  const said = concl?.match(/P0\s*(\d+)\s*项/)?.[1];
  if (said !== undefined && Number(said) !== p0Rows.length)
    problems.push(`结论写 P0 ${said} 项，缺口清单里列了 ${p0Rows.length} 条`);
  if (review && review.p0.length !== p0Rows.length)
    problems.push(`预审详情里列了 ${p0Rows.length} 条 P0，这条消息里是 ${review.p0.length} 条`);

  // 页面分流
  const split = find(secs, /^页面分流/);
  const pageRows = split ? rows(split) : [];
  if (split && !pageRows.length) problems.push("页面分流表是空的");
  if (review && pageRows.length && review.pages.length !== pageRows.length)
    problems.push(`预审详情的页面分流有 ${pageRows.length} 页，这条消息里是 ${review.pages.length} 页`);

  if (review) problems.push(...checkReviewFile(review));
  return problems;
}

/** 只看结果文件本身（报告读不到时也能查） */
export function checkReviewFile(r: Review): string[] {
  const problems: string[] = [];
  if (r.prd_type === "技术方案型") return problems;
  if (!r.pages.length) problems.push("结果里一个页面都没有");
  const shorts = new Set(r.p0.map((p) => p.short));
  if (shorts.size !== r.p0.length) problems.push("有两条 P0 的短标题一样，产品答复时会对不上");
  for (const p of r.p0) if (!p.short?.trim() || !p.detail?.trim()) problems.push("有 P0 缺短标题或说明");
  for (const p of r.pages) {
    if (!CELLS.includes(p.cell)) problems.push(`「${p.name}」的分流「${p.cell}」不是四格之一`);
    for (const b of p.blocked_by ?? [])
      if (!shorts.has(b)) problems.push(`「${p.name}」写着被「${b}」卡住，但 P0 里没有这一条，产品答复后这页解不了锁`);
  }
  return problems;
}

/** 报告路径可能写成 ~/Documents/prd-review-shadow/…（机器人在 launchd 里读不了 ~/Documents），换成数据目录下的同一文件 */
export function reportFile(path: string, base: string): string | undefined {
  if (!path) return undefined;
  const i = path.indexOf("/prd-review-shadow/");
  const p = i >= 0 ? join(base, path.slice(i + "/prd-review-shadow/".length)) : path;
  return existsSync(p) ? p : undefined;
}

/** 机器人用：查一条预审结果。报告读不到时只查结果文件，并说明 */
export function checkReview(r: Review, base: string): string[] {
  const f = reportFile(r.report_path, base);
  if (!f) return [...checkReviewFile(r), ...(r.report_path ? [] : ["结果里没写报告路径"])];
  return checkReport(readFileSync(f, "utf8"), r.prd_type, r);
}

if (import.meta.main) {
  const [md, json] = process.argv.slice(2);
  if (!md) {
    console.error("用法：bun src/review-check.ts <报告.md> [预审结果.json 或考题摘要.json]");
    process.exit(2);
  }
  const extra = json ? JSON.parse(readFileSync(json, "utf8")) : undefined;
  // 考题摘要只有 prd_type，不是完整的预审结果
  const review = extra?.kind === "review" ? (extra as Review) : undefined;
  console.log(JSON.stringify({ problems: checkReport(readFileSync(md, "utf8"), extra?.prd_type, review) }, null, 1));
}
