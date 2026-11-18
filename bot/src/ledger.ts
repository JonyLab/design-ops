// 台账：每条需求一行的汇总表。按 LEDGER 选：feishu-base（默认，飞书多维表格，用 lark-cli 以本人身份写）或 none（不写台账）。
// 要接别的表格（Notion 数据库、钉钉 / 企业微信表格、Google Sheets…），在下面加一个分支，实现 update 即可。
import { execFile } from "node:child_process";
import { readShadow } from "./store";

const LEDGER = (process.env.LEDGER ?? "feishu-base").toLowerCase();

/** 改台账里这条需求的几个字段；返回 "ok" 或一句给人看的原因，写失败时抛错 */
export async function ledgerUpdate(work_item_id: string, fields: Record<string, unknown>, fallbackRecord?: string): Promise<string> {
  if (LEDGER === "none") return "ok";
  if (LEDGER === "feishu-base") return feishuBase(work_item_id, fields, fallbackRecord);
  return `不认识的 LEDGER=${LEDGER}，台账没写`;
}

// ---- 飞书多维表格，写法同定时任务第 5.5 步；表格位置记在 state.json 顶层 ledger ----
async function feishuBase(work_item_id: string, fields: Record<string, unknown>, fallbackRecord?: string) {
  const shadow = readShadow();
  const ledger = shadow?.ledger;
  const record = (shadow?.items[work_item_id]?.ledger_record_id as string | undefined) ?? fallbackRecord;
  if (!ledger || !record) return `台账没有这条需求的行，未同步`;
  const args = [
    "base", "+record-upsert", "--as", "user",
    "--base-token", ledger.base_token, "--table-id", ledger.table,
    "--record-id", record, "--json", JSON.stringify(fields),
  ];
  const { out, err, code } = await new Promise<{ out: string; err: string; code: number }>((resolve) =>
    execFile("lark-cli", args, { timeout: 60_000 }, (e, stdout, stderr) =>
      resolve({ out: String(stdout), err: String(stderr), code: e ? 1 : 0 }),
    ),
  );
  if (code !== 0 || /"ok"\s*:\s*false|"code"\s*:\s*[1-9]/.test(out)) {
    console.error(`[ledger] ${work_item_id} 写入失败`, out.slice(0, 500), err.slice(0, 500));
    throw new Error(`台账写入失败：${(err || out).slice(0, 200)}`);
  }
  return "ok";
}
