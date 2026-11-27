// 需求速览：从预审报告的「## 需求速览」「## 问题与方案」里取出来，给工作台详情页用。
// 第一次接触一条需求的人从详情页开始看，要在这里就能知道：要解决什么、怎么解决、有哪些页面和功能、难在哪。
import { existsSync, readFileSync, statSync } from "node:fs";
import { reportFile } from "./review-check";

export type Overview = {
  /** [标题, 内容, 子条目] —— 来自「- **标题**：内容」 */
  items: { k: string; v: string; sub: string[] }[];
  /** 流程环节 / 页面 / 设计重点 表：第一行是表头 */
  table?: string[][];
  /** 「问题与方案」的结论标题，例如「5. 结论：可以更好」里的「可以更好」 */
  verdict?: string;
};

function section(md: string, re: RegExp): string | undefined {
  const parts = md.split(/^## +/m).slice(1);
  const p = parts.find((x) => re.test(x.split("\n")[0]));
  return p?.slice(p.indexOf("\n") + 1);
}
const strip = (s: string) => s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").trim();

const cache = new Map<string, { at: number; ov?: Overview }>();

export function readOverview(reportPath: string | undefined, base: string): Overview | undefined {
  if (!reportPath) return;
  const f = reportFile(reportPath, base);
  if (!f || !existsSync(f)) return;
  const at = statSync(f).mtimeMs;
  const hit = cache.get(f);
  if (hit && hit.at === at) return hit.ov;
  const md = readFileSync(f, "utf8");
  const body = section(md, /需求速览/);
  let ov: Overview | undefined;
  if (body) {
    const items: Overview["items"] = [];
    const rows: string[][] = [];
    for (const line of body.split("\n")) {
      const top = line.match(/^- \*\*(.+?)\*\*[：:]\s*(.*)$/);
      const sub = line.match(/^\s{2,}- (.+)$/);
      if (top) items.push({ k: top[1].trim(), v: strip(top[2]), sub: [] });
      else if (sub && items.length) items[items.length - 1].sub.push(strip(sub[1]));
      else if (/^\s*\|/.test(line) && !/^\s*\|[\s|:-]+\|?\s*$/.test(line))
        rows.push(line.trim().replace(/^\||\|$/g, "").split("|").map((c) => strip(c)));
    }
    const verdict = section(md, /问题与方案/)?.match(/^### +\d*\.?\s*结论[：:]\s*(.+)$/m)?.[1]?.trim();
    if (items.length || rows.length) ov = { items, ...(rows.length > 1 ? { table: rows } : {}), ...(verdict ? { verdict } : {}) };
  }
  cache.set(f, { at, ov });
  return ov;
}

if (import.meta.main) console.log(JSON.stringify(readOverview(process.argv[2], process.argv[3] ?? ""), null, 1));
