// 消息和弹框的样子。原则：每条消息一个主按钮、最多 3 个，其余进「⋯」。
import type { Button, KnownBlock, Option, Overflow, View } from "@slack/types";
import type { DraftEntry, Page, ReqEntry, Request, ReviewEntry } from "./types";
import { trunc } from "./store";

// Slack 的 *粗体* 紧挨中文时不生效，两边补零宽空格
const zw = (t: string) => t.replace(/\*([^*\n]+)\*/g, "\u200B*$1*\u200B");
const md = (text: string): KnownBlock => ({ type: "section", text: { type: "mrkdwn", text: trunc(zw(text), 2900) } });
// 空的 context 会让整条消息发不出去，没有内容时放一个空格
const ctx = (...texts: string[]): KnownBlock => {
  const t = texts.filter(Boolean).slice(0, 10);
  return { type: "context", elements: (t.length ? t : [" "]).map((x) => ({ type: "mrkdwn" as const, text: trunc(zw(x), 2900) })) };
};
const pt = (text: string, n = 75) => ({ type: "plain_text" as const, text: trunc(text, n) });
const btn = (action_id: string, text: string, value: string, primary = false): Button => ({
  type: "button",
  action_id,
  value,
  text: pt(text),
  ...(primary ? { style: "primary" as const } : {}),
});
const urlBtn = (action_id: string, text: string, url: string): Button => ({ type: "button", action_id, url, text: pt(text) });
const overflow = (action_id: string, opts: [string, string][]): Overflow => ({
  type: "overflow",
  action_id,
  options: opts.slice(0, 5).map(([text, value]) => ({ text: pt(text), value })),
});
const link = (url: string | undefined, label: string) => (url ? `<${url}|${label}>` : "");

export function questionLines(qs: Request["questions"]): string {
  return qs
    .map((q, i) => `${i + 1}. ${q.question}${q.options?.length ? `（${q.options.join(" / ")}）` : ""}`)
    .join("\n");
}

// ---- 页面能不能出 ----
const DRAFT_METHODS = ["playground", "figma", "prototype-kit"];
export const normMethod = (m: string) => {
  const s = m.toLowerCase();
  return DRAFT_METHODS.find((d) => s.includes(d)) ?? m;
};
/** 给人看的出稿方式：网页端（原 playground / prototype-kit）都出到 Claude Design 画布 */
export const methodLabel = (m: string) => {
  const n = normMethod(m);
  return n === "playground" || n === "prototype-kit" ? "Claude Design" : n === "figma" ? "Figma" : n;
};
export const isDeep = (p: Page) => p.cell.includes("深度");
export type PageState = "ok" | "blocked" | "skip";
export function pageState(p: Page, answered: Set<string>): PageState {
  if ((p.blocked_by ?? []).some((b) => !answered.has(b))) return "blocked";
  if (!DRAFT_METHODS.includes(normMethod(p.method))) return "skip";
  return "ok";
}

// ---- 预审结果（发给设计）----
function pmLine(e: ReviewEntry, req?: ReqEntry): string {
  const r = e.review;
  if (!r.p0.length) return "";
  if (!req) return r.pm_note ? `📨 ${r.pm_note}` : "";
  const pm = req.req.pm_name;
  switch (req.status) {
    case "awaiting_designer":
      return `📨 P0 还没发给 ${pm}：点「发给产品」先预览问题，可删改再发`;
    case "sent_to_pm":
      return `📨 已发给 ${pm} · ${req.sent_at ?? ""}，等答复`;
    case "answered":
      return `💬 ${pm} 已答复 · ${req.answered_at ?? ""}，可以「按答复出稿」`;
    case "declined":
      return `这次没发给产品`;
    default:
      return "";
  }
}
function draftLine(d?: DraftEntry): string {
  if (!d) return "";
  const n = d.job.pages.length;
  return {
    queued: `🛠 出稿任务已排队（${n} 页），出稿助手每 10 分钟领一次`,
    running: `🛠 AI 正在出稿（${n} 页）`,
    done: `✅ 已出稿，等你快审`,
    approved: `✅ 快审通过`,
    failed: `⚠️ 上次出稿失败，可在失败消息里重试`,
    redone: `🛠 按意见重出中`,
    cancelled: `已取消出稿`,
  }[d.status];
}

export function reviewBlocks(e: ReviewEntry, req: ReqEntry | undefined, draft: DraftEntry | undefined, superseded = false): KnownBlock[] {
  const r = e.review;
  const blocks: KnownBlock[] = [md(`*${r.title}*\n这是什么：${r.one_liner}\n下一步：${r.next_step}`)];
  if (r.p0.length)
    blocks.push(md(`*要产品先定（P0）*\n${r.p0.map((p, i) => `${i + 1}. *${p.short}*：${p.detail}`).join("\n")}`));
  const answered = new Set<string>();
  const states = r.pages.map((p) => pageState(p, answered));
  const ok = states.filter((s) => s === "ok").length;
  const blocked = states.filter((s) => s === "blocked").length;
  const pageInfo = `可出 ${ok} 页${blocked ? `，${blocked} 页等 P0` : ""}`;
  blocks.push(
    md(
      [
        `排期：${r.schedule}`,
        `页面：${r.pages_summary ? `${r.pages_summary}；` : ""}${pageInfo}`,
        r.note && r.note !== "无" ? `注意：${r.note}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  );
  const c = r.counts ?? {};
  blocks.push(
    ctx(
      [
        r.prd_type,
        `P1 ${c.p1 ?? 0} · P2 ${c.p2 ?? 0} · 研发待定 ${c.pending_dev ?? 0}`,
        link(r.links.pm_doc, "产品版"),
        link(r.links.meegle, "Meegle"),
        link(r.links.weekly, "本周汇总"),
      ]
        .filter(Boolean)
        .join(" · "),
    ),
  );
  if (superseded) {
    blocks.push(ctx("已有新版预审，见下方新消息"));
    return blocks;
  }
  const status = [
    pmLine(e, req),
    draftLine(draft),
    e.no_design ? "🚫 已标记不需要设计（台账改为暂停）" : "",
    e.muted ? "🔕 不再提醒这条需求（台账照常更新）" : "",
  ].filter(Boolean);
  if (status.length) blocks.push(ctx(status.join("\n")));

  const wid = r.work_item_id;
  const elements: (Button | Overflow)[] = [];
  if (!e.no_design && ok + blocked > 0) elements.push(btn("draft_start", "开始出稿", wid, true));
  if (req?.status === "awaiting_designer") elements.push(btn("send_pm", "发给产品", req.req.id));
  if (r.links.report_doc) elements.push(urlBtn("open_link_report", "预审详情", r.links.report_doc));
  const more: [string, string][] = [["重新预审", `force|${wid}`]];
  more.push(e.no_design ? ["撤销「不需要设计」", `undesign|${wid}`] : ["标记不需要设计", `nodesign|${wid}`]);
  more.push(e.muted ? ["恢复提醒", `unmute|${wid}`] : ["不再提醒", `mute|${wid}`]);
  if (req?.status === "awaiting_designer") more.push(["这次不发给产品", `decline|${req.req.id}`]);
  elements.push(overflow("review_more", more));
  blocks.push({ type: "actions", elements });
  return blocks;
}

// ---- 发给产品前预览，可删改 ----
export function sendPmModal(req: Request): View {
  const blocks: KnownBlock[] = [
    md(
      `*发给 ${req.pm_name}*\n${req.req_name}\n清空问题文字就是不问这条；选项一行一个，全部删掉就让产品自由填写。点「发给产品」才会发出。`,
    ),
  ];
  req.questions.forEach((q, i) => {
    blocks.push({
      type: "input",
      block_id: `q${i}`,
      optional: true,
      label: pt(`${i + 1}. ${q.short}`, 2000),
      element: { type: "plain_text_input", action_id: "v", multiline: true, initial_value: q.question },
    });
    blocks.push({
      type: "input",
      block_id: `o${i}`,
      optional: true,
      label: pt("选项（一行一个）"),
      element: {
        type: "plain_text_input",
        action_id: "v",
        multiline: true,
        ...(q.options?.length ? { initial_value: q.options.join("\n") } : {}),
      },
    });
  });
  return {
    type: "modal",
    callback_id: "send_pm_submit",
    private_metadata: req.id,
    title: pt("发给产品前预览", 24),
    submit: pt("发给产品", 24),
    close: pt("取消", 24),
    blocks,
  };
}

// ---- 开始出稿 / 按答复出稿：页面清单 ----
export function draftModal(e: ReviewEntry, answered: Set<string>, meta: { wid: string; req?: string }): View {
  const r = e.review;
  const rows = r.pages.map((p, i) => ({ p, i, s: pageState(p, answered) }));
  const ok = rows.filter((x) => x.s === "ok");
  const blocked = rows.filter((x) => x.s === "blocked");
  const skip = rows.filter((x) => x.s === "skip");
  const unlocked = ok.filter((x) => x.p.blocked_by?.length);
  const blocks: KnownBlock[] = [
    md(
      `*${r.req_name}*\n勾选这次要出的页面。出稿在设计系统仓库的独立分支里跑，不动主分支；出完私信你截图。`,
    ),
  ];
  if (unlocked.length) blocks.push(ctx(`🔓 已按产品答复解锁：${unlocked.map((x) => x.p.name).join("、")}`));
  for (let k = 0; k < ok.length; k += 10) {
    const chunk = ok.slice(k, k + 10);
    const options: Option[] = chunk.map((x) => ({
      text: pt(x.p.name),
      description: pt(`${x.p.cell} · ${methodLabel(x.p.method)}${x.p.cell.includes("不介入") ? " · 研发可自己出" : ""}`),
      value: String(x.i),
    }));
    // 按答复出稿时只默认勾刚解锁的页面；否则默认勾除「不介入」以外的
    const initial = options.filter((_, j) =>
      meta.req && unlocked.length ? !!chunk[j].p.blocked_by?.length : !chunk[j].p.cell.includes("不介入"),
    );
    blocks.push({
      type: "input",
      block_id: `pages${k}`,
      optional: true,
      label: pt(k === 0 ? "页面" : "页面（续）"),
      element: { type: "checkboxes", action_id: "pick", options, ...(initial.length ? { initial_options: initial } : {}) },
    });
  }
  const deep = ok.filter((x) => isDeep(x.p)).slice(0, 10);
  if (deep.length) {
    const options: Option[] = deep.map((x) => ({ text: pt(`${x.p.name}：出 2～3 版对比`), value: String(x.i) }));
    blocks.push({
      type: "input",
      block_id: "compare",
      optional: true,
      label: pt("深度介入页"),
      hint: pt("方向先于稿子：先出几版不同结构对比，再挑一版细化", 150),
      element: { type: "checkboxes", action_id: "pick", options, initial_options: options },
    });
  }
  if (blocked.length)
    blocks.push(
      ctx(`🔒 *暂不能出*\n${blocked.map((x) => `${x.p.name}：等 P0「${x.p.blocked_by!.filter((b) => !answered.has(b)).join("」「")}」`).join("\n")}`),
    );
  if (skip.length)
    blocks.push(ctx(`*不在出稿范围*\n${skip.map((x) => `${x.p.name}（${x.p.method}${x.p.reason ? `，${x.p.reason}` : ""}）`).join("\n")}`));
  if (ok.length)
    blocks.push({
      type: "input",
      block_id: "note",
      optional: true,
      label: pt("给出稿 AI 的补充说明"),
      element: { type: "plain_text_input", action_id: "v", multiline: true },
    });
  return {
    type: "modal",
    callback_id: "draft_submit",
    private_metadata: JSON.stringify(meta),
    title: pt(meta.req ? "按答复出稿" : "开始出稿", 24),
    ...(ok.length ? { submit: pt("开始出稿", 24) } : {}),
    close: pt(ok.length ? "取消" : "关闭", 24),
    blocks: ok.length ? blocks : [...blocks, md("现在没有能出的页面。")],
  };
}

export function draftStatusBlocks(d: DraftEntry): KnownBlock[] {
  const j = d.job;
  const head =
    d.status === "running" ? "🛠 AI 正在出稿" : d.status === "cancelled" ? "已取消出稿" : d.status === "queued" ? "🛠 出稿任务已排队" : "🛠 出稿任务";
  const pages = j.pages.map((p) => `${p.name}${p.variants > 1 ? `（${p.variants} 版对比）` : ""}`).join("、");
  const blocks: KnownBlock[] = [
    md(`*${head} · ${j.req_name}*\n${pages}${j.feedback ? `\n重出意见：${j.feedback}` : ""}`),
    ctx(
      d.status === "queued"
        ? "出稿助手每 10 分钟领一次任务，一般 20～40 分钟出完，出完私信你截图。"
        : d.status === "running"
          ? j.canvas_url
            ? "接着改上次的 Claude Design 画布 · 出完私信你截图和链接"
            : "出完私信你截图和链接"
          : d.status === "cancelled"
            ? ""
            : "结果见下方消息",
    ),
  ];
  if (d.status === "queued") blocks.push({ type: "actions", elements: [btn("draft_cancel", "取消", j.id)] });
  return blocks;
}

// ---- 出稿完成（发给设计）----
export function draftResultBlocks(d: DraftEntry): KnownBlock[] {
  const j = d.job;
  const r = d.result!;
  if (r.status === "error") {
    const blocks: KnownBlock[] = [md(`*⚠️ 出稿失败 · ${j.req_name}*\n${trunc(r.error ?? "未知原因", 1500)}`)];
    if (d.status === "failed") blocks.push({ type: "actions", elements: [btn("draft_retry", "重试", j.id, true)] });
    else blocks.push(ctx("已重新排队"));
    return blocks;
  }
  const pages = (r.pages ?? []).map((p) => `• ${p.url ? `<${p.url}|${p.name}>` : p.name} — ${p.how ?? methodLabel(p.method)}`).join("\n");
  const checks = [r.checks?.lint && `lint ${r.checks.lint}`, r.checks?.design_gates && `设计规范检查 ${r.checks.design_gates}`]
    .filter(Boolean)
    .join(" · ");
  const blocks: KnownBlock[] = [
    md(`*✅ 出稿完成 · ${j.req_name}*${j.feedback ? `（按意见重出：${trunc(j.feedback, 80)}）` : ""}\n${r.summary ?? ""}`),
  ];
  if (pages) blocks.push(md(pages));
  if (r.demo_url) blocks.push(md(`▶ 可操作 demo（按钮能点，示例数据）：<${r.demo_url}|${r.demo_url.replace(/^https?:\/\//, "")}>`));
  if (r.share_url) blocks.push(md(`🔗 分享页（团队内有链接就能看）：<${r.share_url}|${r.share_url.replace(/^https?:\/\//, "")}>`));
  if (r.canvas_url) blocks.push(md(`🎨 Claude Design 画布（只有你能看，在里面直接改）：<${r.canvas_url}|打开画布>`));
  const where = r.canvas_url ? "" : [r.branch && `分支 \`${r.branch}\``, r.worktree && `\`${r.worktree}\``].filter(Boolean).join(" · ");
  const foot = [checks, where].filter(Boolean).join(" · ");
  if (foot) blocks.push(ctx(foot));
  if (d.status === "approved") {
    blocks.push(ctx(`✅ 快审通过 · ${d.approved_at ?? ""} · 台账阶段改为「${d.stage ?? "待过稿"}」，已记进周报`));
    return blocks;
  }
  if (d.status === "redone") {
    blocks.push(ctx("已按意见重出，见新消息"));
    return blocks;
  }
  const elements: (Button | Overflow)[] = [btn("draft_approve", "快审通过", j.id, true), btn("draft_redo", "重出", j.id)];
  const previewUrl = r.demo_url ?? r.share_url ?? r.preview?.url;
  elements.push(previewUrl ? urlBtn("open_link_preview", "打开预览", previewUrl) : btn("draft_preview", "打开预览", j.id));
  const more: [string, string][] = [["快审通过，直接标记已完成", `approve_done|${j.id}`]];
  more.push(["在 Claude 里调设计", `tweak|${j.id}`]);
  if (r.canvas_url) more.push(["画布改完了，重新导出分享页", `reshare|${j.id}`]);
  else if (previewUrl) more.push(["本机打开可交互的稿子", `local|${j.id}`]);
  elements.push(overflow("draft_more", more));
  blocks.push({ type: "actions", elements });
  return blocks;
}

export function previewModal(d: DraftEntry): View {
  const r = d.result!;
  const steps =
    r.preview?.steps ??
    `cd ${r.worktree ?? d.job.worktree}\nvp install\ncd apps/playground && vp dev`;
  return {
    type: "modal",
    title: pt("打开预览", 24),
    close: pt("关闭", 24),
    blocks: [
      md(`*${d.job.req_name}*\n稿子在本机分支 \`${r.branch ?? d.job.branch}\` 上，在终端里跑：`),
      md(`\`\`\`${steps}\`\`\``),
      ...((r.pages ?? []).some((p) => p.url) ? [md((r.pages ?? []).filter((p) => p.url).map((p) => `• ${p.name}：${p.url}`).join("\n"))] : []),
    ],
  };
}

export function tweakModal(d: DraftEntry): View {
  const r = d.result!;
  if (r.canvas_url)
    return {
      type: "modal",
      title: pt("在 Claude 里调设计", 24),
      close: pt("关闭", 24),
      blocks: [
        md(`*${d.job.req_name}*\n比「重出」更适合细调：在 Claude Design 画布里直接改，或在画布上留评论让 Claude 改。`),
        md(`*1.* <${r.canvas_url}|打开画布>（用的是设计系统的真组件，点右上角 ▶ 能操作）`),
        md("*2.* 直接拖改、改字，或选中一块留评论说想怎么改，比如「列表改成表格，状态放第二列」。"),
        md("*3.* 改满意了回到这条消息，点「⋯ → 画布改完了，重新导出分享页」。分享页和 demo 链接不变，转出去的人刷新就能看到新版。"),
        ctx("画布默认只有你能看；要直接给别人画布链接，在画布右上角「分享」里打开。调完记得回来点「快审通过」。"),
      ],
    };
  const wt = r.worktree ?? d.job.worktree;
  return {
    type: "modal",
    title: pt("在 Claude 里调设计", 24),
    close: pt("关闭", 24),
    blocks: [
      md(`*${d.job.req_name}*\n比「重出」更适合细调：你一句一句说，它当场改，你在本机预览里当场看。`),
      md(`*1.* 打开 Claude 应用 → Code → 新建会话，文件夹选：\n\`\`\`${wt}\`\`\``),
      md(
        "*2.* 直接说想怎么改，比如「合约详情用方向 B，差异列表放右侧」。它已经读过这份稿子的需求、预审报告、产品答复和你之前的重出意见（文件夹里的 CLAUDE.local.md）。",
      ),
      md("*3.* 调满意了说「更新 demo 和分享页」。链接不变，转出去的人刷新就能看到新版。"),
      ctx(`稿子在本机分支 \`${r.branch ?? d.job.branch}\`，不会推到远端。调完记得回来点「快审通过」。`),
    ],
  };
}

export function redoModal(id: string): View {
  return {
    type: "modal",
    callback_id: "redo_submit",
    private_metadata: id,
    title: pt("重出", 24),
    submit: pt("重出", 24),
    close: pt("取消", 24),
    blocks: [
      {
        type: "input",
        block_id: "fb",
        label: pt("这一版哪里不对？一句话就行"),
        element: { type: "plain_text_input", action_id: "v", multiline: true, placeholder: pt("例如：详情页改成双栏，左边列表右边详情") },
      },
    ],
  };
}

// ---- 产品答复后（发给设计）----
export function answerBlocks(e: ReqEntry, latest = true): KnownBlock[] {
  const answers = e.answers ?? [];
  const answered = answers.filter((a) => a.choice || a.note).length;
  const lines = answers
    .map((a, i) => `${i + 1}. ${a.short}：${[a.choice, a.note].filter(Boolean).join("；") || "（未答）"}`)
    .join("\n");
  const blocks: KnownBlock[] = [
    md(`*💬 ${e.req.pm_name} 答复了 · ${e.req.req_name}*${e.origin === "followup" ? "（补充问题）" : ""}\n已答 ${answered}/${answers.length} 条`),
    md(lines + (e.other ? `\n其他说明：${e.other}` : "")),
    ctx(`${link(e.req.doc_url, "预审详情")} · 下次定时任务会把答复回填到文档${latest ? "" : " · 产品改过答复，以新消息为准"}`),
  ];
  if (latest)
    blocks.push({
      type: "actions",
      elements: [btn("draft_answers", "按答复出稿", e.req.id, true), btn("followup", "再问一句", e.req.id)],
    });
  return blocks;
}

export function followupModal(req: Request): View {
  return {
    type: "modal",
    callback_id: "followup_submit",
    private_metadata: req.id,
    title: pt("再问一句", 24),
    submit: pt("发给产品", 24),
    close: pt("取消", 24),
    blocks: [
      md(`*发给 ${req.pm_name}*：${req.req_name}\n作为补充问题发出，产品仍在表单里回答。点「发给产品」才会发出。`),
      {
        type: "input",
        block_id: "q",
        label: pt("问题"),
        element: { type: "plain_text_input", action_id: "v", multiline: true },
      },
      {
        type: "input",
        block_id: "o",
        optional: true,
        label: pt("选项（一行一个）"),
        element: { type: "plain_text_input", action_id: "v", multiline: true },
      },
    ],
  };
}

// ---- 产品收到的消息 ----
export function pmBlocks(e: ReqEntry, designer: string): KnownBlock[] {
  const r = e.req;
  const blocks: KnownBlock[] = [
    md(`*${r.title}*`),
    md(questionLines(r.questions)),
    ctx(`这是设计预审对 PRD 的自动检查，以上几点定下来才能开始出设计稿。有疑问找 <@${designer}>。${link(r.doc_url, "预审详情")}`),
  ];
  const answered = e.status === "answered";
  if (answered) blocks.push(ctx(`已提交答复 · ${e.answered_at}`));
  blocks.push({
    type: "actions",
    elements: [btn("reply", answered ? "修改答复" : "逐条回复", r.id, !answered)],
  });
  return blocks;
}

/** 旧格式：单独一条「待你确认：发给产品」（定时任务改版前写进队列的请求） */
export function legacyDesignerBlocks(e: ReqEntry): KnownBlock[] {
  const r = e.req;
  const blocks: KnownBlock[] = [
    md(`*待你确认：发给 ${r.pm_name}*\n${r.title}`),
    md(questionLines(r.questions)),
    ctx(link(r.doc_url, "预审详情")),
  ];
  if (e.status === "awaiting_designer") {
    blocks.push({ type: "actions", elements: [btn("send_pm", "发给产品", r.id, true), btn("decline", "不发", r.id)] });
  } else {
    const label =
      e.status === "declined" ? "已决定不发" : e.status === "answered" ? `${r.pm_name} 已答复` : `已发给 ${r.pm_name} · ${e.sent_at ?? ""}`;
    blocks.push(ctx(label));
  }
  return blocks;
}

export function errorBlocks(text: string, id: string, done: boolean): KnownBlock[] {
  return [
    md(`⚠️ ${text}`),
    done ? ctx("已重试") : { type: "actions", elements: [btn("retry", "重试", id, true)] },
  ];
}

export function replyModal(e: ReqEntry): View {
  const r = e.req;
  const prev = e.answers ?? [];
  const blocks: KnownBlock[] = [md(`*${trunc(r.req_name, 200)}*\n每条都选填，能答几条答几条。`)];
  r.questions.forEach((q, i) => {
    const p = prev[i];
    if (q.options?.length) {
      const opts = q.options.map((o) => ({ text: pt(o), value: trunc(o, 150) }));
      const initial = opts.find((o) => o.value === p?.choice);
      blocks.push({
        type: "input",
        block_id: `q${i}`,
        optional: true,
        label: pt(`${i + 1}. ${q.question}`, 2000),
        element: { type: "radio_buttons", action_id: "choice", options: opts, ...(initial ? { initial_option: initial } : {}) },
      });
      blocks.push({
        type: "input",
        block_id: `q${i}_note`,
        optional: true,
        label: pt("补充说明"),
        element: { type: "plain_text_input", action_id: "note", ...(p?.note ? { initial_value: p.note } : {}) },
      });
    } else {
      blocks.push({
        type: "input",
        block_id: `q${i}`,
        optional: true,
        label: pt(`${i + 1}. ${q.question}`, 2000),
        element: { type: "plain_text_input", action_id: "note", multiline: true, ...(p?.note ? { initial_value: p.note } : {}) },
      });
    }
  });
  blocks.push({
    type: "input",
    block_id: "other",
    optional: true,
    label: pt("其他说明"),
    element: { type: "plain_text_input", action_id: "note", multiline: true, ...(e.other ? { initial_value: e.other } : {}) },
  });
  return {
    type: "modal",
    callback_id: "reply_submit",
    private_metadata: r.id,
    title: pt("回复设计预审", 24),
    submit: pt("提交", 24),
    close: pt("取消", 24),
    blocks,
  };
}
