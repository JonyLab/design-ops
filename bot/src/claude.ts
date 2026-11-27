// 机器人在后台起的 Claude（claude -p）统一从这里拿启动参数和环境。
// 权限靠命令行参数锁死，不靠提示词自觉：
// - Meegle 同步、Meegle 回写：dontAsk 模式 + 白名单，白名单外的工具一律拒绝；
// - 预审、出稿：要读写飞书文档和代码库，仍用 auto 模式，但禁掉 Meegle 写工具、Slack、飞书发消息 / 发邮件
//   （发给产品只能走机器人的「发给产品」按钮）。
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { BASE } from "./store";

/** Meegle 的全部写工具 */
const MEEGLE_WRITE = [
  "add_comment",
  "create_fixed_view",
  "create_resource_work_item",
  "create_wbs_draft",
  "create_workitem",
  "edit_wbs_draft",
  "publish_wbs_draft",
  "reset_wbs_draft",
  "transition_node",
  "transition_state",
  "update_field",
  "update_fixed_view",
  "update_node",
  "update_node_subtask",
  "upload_file",
].map((t) => `mcp__meegle__${t}`);

/** 所有后台 Claude 都不许碰的：Slack、飞书发消息 / 发邮件 */
const NO_SEND = ["mcp__plugin_engineering_slack", "Bash(lark-cli im *)", "Bash(lark-cli mail *)"];

/** 去掉 Slack token 等凭证：后台 Claude 用不到，也不该看到 */
export function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^SLACK_|TOKEN|SECRET/i.test(k)) delete env[k];
  return env;
}

/** 数据目录下某个子目录的写权限（绝对路径规则要以 // 开头）。
 *  ~/Documents/prd-review-shadow 是符号链接，权限检查按真实路径比，两种写法都放上 */
const writeUnder = (sub: string) =>
  [...new Set([BASE, realBase()])].map((b) => `Edit(/${join(b, sub)}/**)`);
function realBase() {
  try {
    return realpathSync(BASE);
  } catch {
    return BASE;
  }
}

/** 只读同步：只能查 Meegle、读文件、往 meegle-sync/ 写结果 */
export function syncArgs(prompt: string): string[] {
  return locked(prompt, [
    "ToolSearch",
    "Read",
    "mcp__meegle__search_by_mql",
    "mcp__meegle__get_workitem_brief",
    "mcp__meegle__get_node_detail",
    ...writeUnder("meegle-sync"),
  ]);
}

/** 回写：只有回写规则里列的几个 Meegle 工具，文件只能动 meegle-ops/ */
export function writebackArgs(prompt: string): string[] {
  return locked(prompt, [
    "ToolSearch",
    "Read",
    "Glob",
    "mcp__meegle__search_user_info",
    "mcp__meegle__get_node_detail",
    "mcp__meegle__update_node",
    "mcp__meegle__update_field",
    "mcp__meegle__add_comment",
    "mcp__meegle__get_transition_required",
    "mcp__meegle__transition_node",
    // 设计系统待优化：查重、找下个迭代、建个人需求（字段由回写规则限定）
    "mcp__meegle__search_by_mql",
    "mcp__meegle__create_workitem",
  // 公开版：建单前查这个模板有哪些必填字段（各空间配置不同）
  "mcp__meegle__get_workitem_field_meta",
    ...writeUnder("meegle-ops"),
    "Bash(ls *)",
    "Bash(stat *)",
    "Bash(date *)",
    "Bash(mkdir -p *)",
    "Bash(mv *)",
  ]);
}

/** 预审、出稿：auto 模式，但禁掉 Meegle 写和一切发消息的途径 */
export function broadArgs(prompt: string, dirs: string[]): string[] {
  const settings = { permissions: { deny: [...MEEGLE_WRITE, ...NO_SEND] } };
  return ["-p", prompt, "--permission-mode", "auto", ...dirs.flatMap((d) => ["--add-dir", d]), "--settings", JSON.stringify(settings)];
}

function locked(prompt: string, allow: string[]): string[] {
  // 用 --settings 传规则：路径里有空格（Application Support），--allowedTools 会按空格拆开
  const settings = { permissions: { defaultMode: "dontAsk", allow, deny: NO_SEND } };
  return ["-p", prompt, "--permission-mode", "dontAsk", "--add-dir", BASE, "--settings", JSON.stringify(settings)];
}
