// 轻量需求来源链接与标签解析测试：可用 `bun sim/test-tracker.ts` 或 `node sim/test-tracker.ts` 直接运行。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "design-ops-store-test-"));
process.env.PRD_REVIEW_DIR = tempDir;

try {
  const { trackerLabel, trackerUrl } = await import("../src/store.ts");

  assert.equal(trackerLabel("meegle"), "Meegle");
  assert.equal(trackerLabel("github"), "GitHub");
  assert.equal(trackerLabel("linear"), "Linear");
  assert.equal(trackerLabel("local-md"), "需求");
  assert.equal(trackerLabel("none"), "需求");

  // Meegle：仅纯数字编号有效
  assert.equal(trackerUrl("10001", "meegle", "https://project.feishu.cn/sp/story/detail/{id}"), "https://project.feishu.cn/sp/story/detail/10001");
  assert.equal(trackerUrl("ENG-12", "meegle", "https://project.feishu.cn/sp/story/detail/{id}"), undefined);
  assert.equal(trackerUrl("test-10001", "meegle", "https://project.feishu.cn/sp/story/detail/{id}"), undefined);

  // GitHub：支持纯数字和 gh-<num>
  assert.equal(trackerUrl("42", "github", "https://github.com/acme/app/issues/{id}"), "https://github.com/acme/app/issues/42");
  assert.equal(trackerUrl("gh-42", "github", "https://github.com/acme/app/issues/{id}"), "https://github.com/acme/app/issues/42");
  assert.equal(trackerUrl("test-42", "github", "https://github.com/acme/app/issues/{id}"), undefined);

  // Linear：支持 TEAM-123 格式
  assert.equal(trackerUrl("ENG-123", "linear", "https://linear.app/acme/issue/{id}"), "https://linear.app/acme/issue/ENG-123");
  assert.equal(trackerUrl("not linear", "linear", "https://linear.app/acme/issue/{id}"), undefined);
  assert.equal(trackerUrl("test-1", "linear", "https://linear.app/acme/issue/{id}"), undefined);

  // local-md：有配置模板时替换安全 slug，无模板返回 undefined
  assert.equal(trackerUrl("member-points", "local-md", "https://docs.example.com/{id}"), "https://docs.example.com/member-points");
  assert.equal(trackerUrl("member-points", "local-md", ""), undefined);

  console.log("trackerUrl / trackerLabel 测试通过");
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
