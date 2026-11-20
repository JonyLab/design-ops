// 消息和表单的样子（和聊天平台无关，见 chat/model.ts）。原则：每条消息一个主按钮、最多 3 个，其余进「⋯」。
import { actions, btn, ctx, link, md, urlBtn, type Block, type Btn, type Field, type Form, type Opt } from "./chat/model";
import type { DraftEntry, Page, ReqEntry, Request, ReviewEntry } from "./types";
import { isRisky } from "./review-check";
import { isTest as isTestId, trunc } from "./store";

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

export function reviewBlocks(e: ReviewEntry, req: ReqEntry | undefined, draft: DraftEntry | undefined, superseded = false): Block[] {
  const r = e.review;
  const blocks: Block[] = [md(`*${r.title}*\n这是什么：${r.one_liner}\n下一步：${r.next_step}`)];
  if (e.check_problems?.length) {
    const how = r.work_item_id.startsWith("test-") ? "测试数据，不退回重审" : "已自动重审过一次";
    const hint = e.check_problems.some(isRisky) ? "\n发给产品、开始出稿前，先点「预审详情」核对 P0 和页面。" : "";
    blocks.push(ctx(`⚠️ 质检没过（${how}）：\n${e.check_problems.map((p) => `• ${p}`).join("\n")}${hint}`));
  }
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
        link(r.links.meegle, "需求"),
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
  const buttons: Btn[] = [];
  if (!e.no_design && ok + blocked > 0) buttons.push(btn("draft_start", "开始出稿", wid, true));
  if (req?.status === "awaiting_designer") buttons.push(btn("send_pm", "发给产品", req.req.id));
  if (r.links.report_doc) buttons.push(urlBtn("预审详情", r.links.report_doc));
  const more: [string, string][] = [["重新预审", `force|${wid}`]];
  more.push(e.no_design ? ["撤销「不需要设计」", `undesign|${wid}`] : ["标记不需要设计", `nodesign|${wid}`]);
  more.push(e.muted ? ["恢复提醒", `unmute|${wid}`] : ["不再提醒", `mute|${wid}`]);
  if (req?.status === "awaiting_designer") more.push(["这次不发给产品", `decline|${req.req.id}`]);
  blocks.push(actions(buttons, { action: "review_more", options: more }));
  return blocks;
}

// ---- 发给产品前预览，可删改 ----
export function sendPmModal(req: Request): Form {
  const fields: Field[] = [
    {
      t: "md",
      text: `*发给 ${req.pm_name}*\n${req.req_name}\n清空问题文字就是不问这条；选项一行一个，全部删掉就让产品自由填写。点「发给产品」才会发出。`,
    },
  ];
  req.questions.forEach((q, i) => {
    fields.push({ t: "text", id: `q${i}`, optional: true, label: `${i + 1}. ${q.short}`, multiline: true, initial: q.question });
    fields.push({ t: "text", id: `o${i}`, optional: true, label: "选项（一行一个）", multiline: true, initial: q.options?.join("\n") });
  });
  return { id: "send_pm_submit", meta: req.id, title: "发给产品前预览", submit: "发给产品", close: "取消", fields };
}

// ---- 开始出稿 / 按答复出稿：页面清单 ----
export function draftModal(e: ReviewEntry, answered: Set<string>, meta: { wid: string; req?: string }): Form {
  const r = e.review;
  const rows = r.pages.map((p, i) => ({ p, i, s: pageState(p, answered) }));
  const ok = rows.filter((x) => x.s === "ok");
  const blocked = rows.filter((x) => x.s === "blocked");
  const skip = rows.filter((x) => x.s === "skip");
  const unlocked = ok.filter((x) => x.p.blocked_by?.length);
  const fields: Field[] = [
    { t: "md", text: `*${r.req_name}*\n勾选这次要出的页面。出稿在设计系统仓库的独立分支里跑，不动主分支；出完私信你截图。` },
  ];
  if (unlocked.length) fields.push({ t: "ctx", texts: [`🔓 已按产品答复解锁：${unlocked.map((x) => x.p.name).join("、")}`] });
  if (ok.length) {
    const options: Opt[] = ok.map((x) => ({
      text: x.p.name,
      desc: `${x.p.cell} · ${methodLabel(x.p.method)}${x.p.cell.includes("不介入") ? " · 研发可自己出" : ""}`,
      value: String(x.i),
    }));
    // 按答复出稿时只默认勾刚解锁的页面；否则默认勾除「不介入」以外的
    const initial = ok
      .filter((x) => (meta.req && unlocked.length ? !!x.p.blocked_by?.length : !x.p.cell.includes("不介入")))
      .map((x) => String(x.i));
    fields.push({ t: "checks", id: "pages", optional: true, label: "页面", options, initial });
  }
  const deep = ok.filter((x) => isDeep(x.p)).slice(0, 10);
  if (deep.length) {
    const options: Opt[] = deep.map((x) => ({ text: `${x.p.name}：出 2～3 版对比`, value: String(x.i) }));
    fields.push({
      t: "checks",
      id: "compare",
      optional: true,
      label: "深度介入页",
      hint: "方向先于稿子：先出几版不同结构对比，再挑一版细化",
      options,
      initial: options.map((o) => o.value),
    });
  }
  if (blocked.length)
    fields.push({
      t: "ctx",
      texts: [`🔒 *暂不能出*\n${blocked.map((x) => `${x.p.name}：等 P0「${x.p.blocked_by!.filter((b) => !answered.has(b)).join("」「")}」`).join("\n")}`],
    });
  if (skip.length)
    fields.push({ t: "ctx", texts: [`*不在出稿范围*\n${skip.map((x) => `${x.p.name}（${x.p.method}${x.p.reason ? `，${x.p.reason}` : ""}）`).join("\n")}`] });
  if (ok.length) fields.push({ t: "text", id: "note", optional: true, label: "给出稿 AI 的补充说明", multiline: true });
  else fields.push({ t: "md", text: "现在没有能出的页面。" });
  return {
    ...(ok.length ? { id: "draft_submit", submit: "开始出稿" } : {}),
    meta: JSON.stringify(meta),
    title: meta.req ? "按答复出稿" : "开始出稿",
    close: ok.length ? "取消" : "关闭",
    fields,
  };
}

export function draftStatusBlocks(d: DraftEntry): Block[] {
  const j = d.job;
  const head =
    d.status === "running" ? "🛠 AI 正在出稿" : d.status === "cancelled" ? "已取消出稿" : d.status === "queued" ? "🛠 出稿任务已排队" : "🛠 出稿任务";
  const pages = j.pages.map((p) => `${p.name}${p.variants > 1 ? `（${p.variants} 版对比）` : ""}`).join("、");
  const blocks: Block[] = [
    md(
      `*${head} · ${j.req_name}*\n${pages}${j.qc_fix ? `\n上一版质检没过，正在补：${j.qc_fix.join("；")}` : j.feedback ? `\n重出意见：${j.feedback}` : ""}`,
    ),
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
  if (d.status === "queued") blocks.push(actions([btn("draft_cancel", "取消", j.id)]));
  return blocks;
}

// ---- 出稿完成（发给设计）----
export function draftResultBlocks(d: DraftEntry): Block[] {
  const j = d.job;
  const r = d.result!;
  if (r.status === "error") {
    const blocks: Block[] = [md(`*⚠️ 出稿失败 · ${j.req_name}*\n${trunc(r.error ?? "未知原因", 1500)}`)];
    if (d.status === "failed") blocks.push(actions([btn("draft_retry", "重试", j.id, true)]));
    else blocks.push(ctx("已重新排队"));
    return blocks;
  }
  const pages = (r.pages ?? []).map((p) => `• ${p.url ? `<${p.url}|${p.name}>` : p.name} — ${p.how ?? methodLabel(p.method)}`).join("\n");
  const checks = [r.checks?.lint && `lint ${r.checks.lint}`, r.checks?.design_gates && `设计规范检查 ${r.checks.design_gates}`]
    .filter(Boolean)
    .join(" · ");
  const blocks: Block[] = [
    md(`*✅ 出稿完成 · ${j.req_name}*${j.feedback ? `（按意见重出：${trunc(j.feedback, 80)}）` : ""}\n${r.summary ?? ""}`),
  ];
  if (d.qc_problems?.length && d.status !== "redone")
    blocks.push(
      ctx(
        `⚠️ 质检没过（${isTestId(j.work_item_id) ? "测试数据，不退回补出" : "已自动补出过一次"}）：\n${d.qc_problems.map((p) => `• ${p}`).join("\n")}\n快审时留意这几处，缺的可以点「重出」写明要补什么。`,
      ),
    );
  if (pages) blocks.push(md(pages));
  if (r.demo_url) blocks.push(md(`▶ 可操作 demo（按钮能点，示例数据）：<${r.demo_url}|${r.demo_url.replace(/^https?:\/\//, "")}>`));
  if (r.share_url) blocks.push(md(`🔗 分享页（团队内有链接就能看）：<${r.share_url}|${r.share_url.replace(/^https?:\/\//, "")}>`));
  if (r.canvas_url) blocks.push(md(`🎨 Claude Design 画布（只有你能看，在里面直接改）：<${r.canvas_url}|打开画布>`));
  const where = r.canvas_url ? "" : [r.branch && `分支 \`${r.branch}\``, r.worktree && `\`${r.worktree}\``].filter(Boolean).join(" · ");
  const foot = [checks, where].filter(Boolean).join(" · ");
  if (foot) blocks.push(ctx(foot));
  // 出稿助手的自评只在你点完之后才露出来，免得先看到它的意见影响你的判断（一致率就不准了）
  const sr = r.self_review;
  if (sr && (d.status === "approved" || d.status === "redone")) {
    const mine = d.status === "approved" ? "approve" : "redo";
    const label = { approve: "快审通过", redo: "重出" };
    blocks.push(ctx(`🤖 AI 自评：${label[sr.verdict] ?? sr.verdict}${sr.verdict === mine ? "，和你一致" : "，和你不一样"} · ${trunc(sr.reason, 200)}`));
  }
  if (d.status === "approved") {
    blocks.push(ctx(`✅ 快审通过 · ${d.approved_at ?? ""} · 台账阶段改为「${d.stage ?? "待过稿"}」，已记进周报`));
    return blocks;
  }
  if (d.status === "redone") {
    blocks.push(ctx("已按意见重出，见新消息"));
    return blocks;
  }
  const buttons: Btn[] = [btn("draft_approve", "快审通过", j.id, true), btn("draft_redo", "重出", j.id)];
  const previewUrl = r.demo_url ?? r.share_url ?? r.preview?.url;
  buttons.push(previewUrl ? urlBtn("打开预览", previewUrl) : btn("draft_preview", "打开预览", j.id));
  const more: [string, string][] = [["快审通过，直接标记已完成", `approve_done|${j.id}`]];
  more.push(["在 Claude 里调设计", `tweak|${j.id}`]);
  if (r.canvas_url) more.push(["画布改完了，重新导出分享页", `reshare|${j.id}`]);
  else if (previewUrl) more.push(["本机打开可交互的稿子", `local|${j.id}`]);
  blocks.push(actions(buttons, { action: "draft_more", options: more }));
  return blocks;
}

export function previewModal(d: DraftEntry): Form {
  const r = d.result!;
  const steps = r.preview?.steps ?? `cd ${r.worktree ?? d.job.worktree}\nvp install\ncd apps/playground && vp dev`;
  const urls = (r.pages ?? []).filter((p) => p.url);
  return {
    title: "打开预览",
    close: "关闭",
    fields: [
      { t: "md", text: `*${d.job.req_name}*\n稿子在本机分支 \`${r.branch ?? d.job.branch}\` 上，在终端里跑：` },
      { t: "md", text: `\`\`\`${steps}\`\`\`` },
      ...(urls.length ? [{ t: "md" as const, text: urls.map((p) => `• ${p.name}：${p.url}`).join("\n") }] : []),
    ],
  };
}

export function tweakModal(d: DraftEntry): Form {
  const r = d.result!;
  if (r.canvas_url)
    return {
      title: "在 Claude 里调设计",
      close: "关闭",
      fields: [
        { t: "md", text: `*${d.job.req_name}*\n比「重出」更适合细调：在 Claude Design 画布里直接改，或在画布上留评论让 Claude 改。` },
        { t: "md", text: `*1.* <${r.canvas_url}|打开画布>（用的是设计系统的真组件，点右上角 ▶ 能操作）` },
        { t: "md", text: "*2.* 直接拖改、改字，或选中一块留评论说想怎么改，比如「列表改成表格，状态放第二列」。" },
        { t: "md", text: "*3.* 改满意了回到这条消息，点「⋯ → 画布改完了，重新导出分享页」。分享页和 demo 链接不变，转出去的人刷新就能看到新版。" },
        { t: "ctx", texts: ["画布默认只有你能看；要直接给别人画布链接，在画布右上角「分享」里打开。调完记得回来点「快审通过」。"] },
      ],
    };
  const wt = r.worktree ?? d.job.worktree;
  return {
    title: "在 Claude 里调设计",
    close: "关闭",
    fields: [
      { t: "md", text: `*${d.job.req_name}*\n比「重出」更适合细调：你一句一句说，它当场改，你在本机预览里当场看。` },
      { t: "md", text: `*1.* 打开 Claude 应用 → Code → 新建会话，文件夹选：\n\`\`\`${wt}\`\`\`` },
      {
        t: "md",
        text: "*2.* 直接说想怎么改，比如「合约详情用方向 B，差异列表放右侧」。它已经读过这份稿子的需求、预审报告、产品答复和你之前的重出意见（文件夹里的 CLAUDE.local.md）。",
      },
      { t: "md", text: "*3.* 调满意了说「更新 demo 和分享页」。链接不变，转出去的人刷新就能看到新版。" },
      { t: "ctx", texts: [`稿子在本机分支 \`${r.branch ?? d.job.branch}\`，不会推到远端。调完记得回来点「快审通过」。`] },
    ],
  };
}

/** 产品答复表单里每条预审 P0 下面的选项：勾了就算这条 P0 是误报 */
export const NA_ANSWER = "PRD 里已经写了 / 这条不需要定";

export function redoModal(id: string): Form {
  return {
    id: "redo_submit",
    meta: id,
    title: "重出",
    submit: "重出",
    close: "取消",
    fields: [
      { t: "text", id: "fb", label: "这一版哪里不对？一句话就行", multiline: true, placeholder: "例如：详情页改成双栏，左边列表右边详情" },
      {
        t: "checks",
        id: "missed",
        optional: true,
        label: "原因",
        options: [{ text: "这是 PRD 没说清、预审也没问出来的问题", desc: "勾了会记进预审准确度，每周复盘时看要不要改预审规则", value: "missed" }],
      },
    ],
  };
}

// ---- 产品答复后（发给设计）----
export function answerBlocks(e: ReqEntry, latest = true): Block[] {
  const answers = e.answers ?? [];
  const answered = answers.filter((a) => a.choice || a.note).length;
  const lines = answers
    .map((a, i) => `${i + 1}. ${a.short}：${[a.choice, a.note].filter(Boolean).join("；") || "（未答）"}`)
    .join("\n");
  const blocks: Block[] = [
    md(`*💬 ${e.req.pm_name} 答复了 · ${e.req.req_name}*${e.origin === "followup" ? "（补充问题）" : ""}\n已答 ${answered}/${answers.length} 条`),
    md(lines + (e.other ? `\n其他说明：${e.other}` : "")),
    ctx(`${link(e.req.doc_url, "预审详情")} · 下次定时任务会把答复回填到文档${latest ? "" : " · 产品改过答复，以新消息为准"}`),
  ];
  if (latest) blocks.push(actions([btn("draft_answers", "按答复出稿", e.req.id, true), btn("followup", "再问一句", e.req.id)]));
  return blocks;
}

export function followupModal(req: Request): Form {
  return {
    id: "followup_submit",
    meta: req.id,
    title: "再问一句",
    submit: "发给产品",
    close: "取消",
    fields: [
      { t: "md", text: `*发给 ${req.pm_name}*：${req.req_name}\n作为补充问题发出，产品仍在表单里回答。点「发给产品」才会发出。` },
      { t: "text", id: "q", label: "问题", multiline: true },
      { t: "text", id: "o", optional: true, label: "选项（一行一个）", multiline: true },
    ],
  };
}

// ---- 产品收到的消息 ----
export function pmBlocks(e: ReqEntry, designer: string): Block[] {
  const r = e.req;
  const blocks: Block[] = [
    md(`*${r.title}*`),
    md(questionLines(r.questions)),
    ctx(`这是设计预审对 PRD 的自动检查，以上几点定下来才能开始出设计稿。有疑问找 <@${designer}>。${link(r.doc_url, "预审详情")}`),
  ];
  const answered = e.status === "answered";
  if (answered) blocks.push(ctx(`已提交答复 · ${e.answered_at}`));
  blocks.push(actions([btn("reply", answered ? "修改答复" : "逐条回复", r.id, !answered)]));
  return blocks;
}

/** 旧格式：单独一条「待你确认：发给产品」（定时任务改版前写进队列的请求） */
export function legacyDesignerBlocks(e: ReqEntry): Block[] {
  const r = e.req;
  const blocks: Block[] = [md(`*待你确认：发给 ${r.pm_name}*\n${r.title}`), md(questionLines(r.questions)), ctx(link(r.doc_url, "预审详情"))];
  if (e.status === "awaiting_designer") {
    blocks.push(actions([btn("send_pm", "发给产品", r.id, true), btn("decline", "不发", r.id)]));
  } else {
    const label =
      e.status === "declined" ? "已决定不发" : e.status === "answered" ? `${r.pm_name} 已答复` : `已发给 ${r.pm_name} · ${e.sent_at ?? ""}`;
    blocks.push(ctx(label));
  }
  return blocks;
}

export function errorBlocks(text: string, id: string, done: boolean): Block[] {
  return [md(`⚠️ ${text}`), done ? ctx("已重试") : actions([btn("retry", "重试", id, true)])];
}

export function replyModal(e: ReqEntry): Form {
  const r = e.req;
  const prev = e.answers ?? [];
  const fields: Field[] = [{ t: "md", text: `*${trunc(r.req_name, 200)}*\n每条都选填，能答几条答几条。` }];
  r.questions.forEach((q, i) => {
    const p = prev[i];
    if (q.options?.length) {
      const opts: Opt[] = q.options.map((o) => ({ text: o, value: trunc(o, 150) }));
      const initial = opts.find((o) => o.value === p?.choice)?.value;
      fields.push({ t: "radio", id: `q${i}`, optional: true, label: `${i + 1}. ${q.question}`, options: opts, initial });
      fields.push({ t: "text", id: `q${i}_note`, optional: true, label: "补充说明", initial: p?.note });
    } else {
      fields.push({ t: "text", id: `q${i}`, optional: true, label: `${i + 1}. ${q.question}`, multiline: true, initial: p?.note });
    }
    // 只给预审提的 P0 加：设计的追问是人问的，不算预审误报
    if (e.origin === "review") {
      fields.push({ t: "checks", id: `q${i}_na`, optional: true, label: "或者", options: [{ text: NA_ANSWER, value: "na" }], initial: p?.na ? ["na"] : [] });
    }
  });
  fields.push({ t: "text", id: "other", optional: true, label: "其他说明", multiline: true, initial: e.other });
  return { id: "reply_submit", meta: r.id, title: "回复设计预审", submit: "提交", close: "取消", fields };
}
