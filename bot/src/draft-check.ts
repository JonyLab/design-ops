// 出稿结果质检：私信设计快审之前，先查「东西齐不齐、能不能打开」。不判断设计好不好。
// 命令行：bun src/draft-check.ts <出稿结果.json> <出稿任务.json>   输出 {"problems": [...]}
import { existsSync, readFileSync, statSync } from "node:fs";
import { BASE } from "./store";
import { reportFile } from "./review-check";
import type { DraftJob, DraftResult } from "./types";

const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
const sameName = (a: string, b: string) => {
  const x = norm(a), y = norm(b);
  return x === y || x.includes(y) || y.includes(x);
};
/** 网页端页面：出 Claude Design 画布，要有分享页和 demo */
const isWeb = (method: string) => !/figma|不出稿/i.test(method);

/** 链接能不能打开：404、410、5xx 算打不开；网络不通、超时不算（可能只是本机网络问题） */
async function broken(url: string): Promise<number | undefined> {
  try {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return r.status === 404 || r.status === 410 || r.status >= 500 ? r.status : undefined;
  } catch {
    return undefined;
  }
}

export async function checkDraft(job: DraftJob, r: DraftResult, base = BASE): Promise<string[]> {
  if (r.status !== "ok" || job.mode === "share" || r.linked) return [];
  const problems: string[] = [];

  const got = r.pages ?? [];
  const missing = job.pages.filter((p) => !got.some((g) => sameName(g.name, p.name)));
  if (missing.length) problems.push(`勾选的页面少出了 ${missing.length} 页：${missing.map((p) => `「${p.name}」`).join("")}`);

  for (const p of job.pages.filter((p) => !isWeb(p.method))) {
    const g = got.find((x) => sameName(x.name, p.name));
    if (g && !g.url) problems.push(`「${p.name}」是 APP 页，结果里没给 Figma 链接`);
  }

  const shots = r.screenshots ?? [];
  const bad = shots.filter((p) => {
    const f = reportFile(p, base);
    return !f || statSync(f).size === 0;
  });
  if (!shots.length) problems.push("一张截图都没有，快审只能打开链接看");
  else if (bad.length) problems.push(`${bad.length} 张截图找不到文件或是空的`);

  if (job.pages.some((p) => isWeb(p.method)) && !job.no_publish) {
    if (!r.share_url) problems.push("没有分享页链接");
    if (!r.demo_url) problems.push("没有可操作 demo 的链接");
    const [s, d] = await Promise.all([r.share_url ? broken(r.share_url) : undefined, r.demo_url ? broken(r.demo_url) : undefined]);
    if (s) problems.push(`分享页打不开（HTTP ${s}）`);
    if (d) problems.push(`可操作 demo 打不开（HTTP ${d}）`);
  }
  return problems;
}

if (import.meta.main) {
  const [res, job] = process.argv.slice(2);
  if (!res || !job || !existsSync(job)) {
    console.error("用法：bun src/draft-check.ts <出稿结果.json> <出稿任务.json>");
    process.exit(2);
  }
  const problems = await checkDraft(JSON.parse(readFileSync(job, "utf8")), JSON.parse(readFileSync(res, "utf8")));
  console.log(JSON.stringify({ problems }));
}
