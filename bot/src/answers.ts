// 只用看板（CHAT=none）时，产品的答复由你贴进看板：这里生成模板、把贴进来的字对回每个问题。
import type { Answer, ReqEntry } from "./types";

/** 记答复的模板：每段一个问题，「答：」后面填 */
export function answerTemplateText(e: ReqEntry, prefill: { short: string; answer: string }[] = []): string {
  return e.req.questions
    .map((q, i) => {
      const got = prefill.find((p) => p.short === q.short)?.answer ?? e.answers?.[i]?.choice ?? e.answers?.[i]?.note ?? "";
      return [`【${q.short}】${q.question}`, ...(q.options?.length ? [`选项：${q.options.join(" / ")}`] : []), `答：${got}`].join("\n");
    })
    .join("\n\n");
}
/** 把贴进来的答复对回每个问题：按【标题】找段落，取「答：」后面的字；正好是某个选项就记成选择 */
export function parseAnswers(e: ReqEntry, text: string): Answer[] {
  const parts = text.split(/\n(?=【)/);
  return e.req.questions.map((q) => {
    const seg = parts.find((p) => p.trim().startsWith(`【${q.short}】`)) ?? "";
    const m = seg.match(/答[:：]\s*([\s\S]*)$/);
    const ans = (m?.[1] ?? "").trim();
    if (!ans) return { short: q.short, question: q.question };
    // 选项有包含关系时（「做」和「做一半」）先认长的
    const choice = [...(q.options ?? [])].sort((x, y) => y.length - x.length).find((o) => o === ans || ans.startsWith(o));
    const note = choice ? ans.slice(choice.length).replace(/^[\s，,。；;：:]+/, "") : ans;
    return { short: q.short, question: q.question, ...(choice ? { choice } : {}), ...(note ? { note } : {}) };
  });
}
