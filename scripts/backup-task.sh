#!/bin/zsh
# 把 Claude 应用里的定时任务提示词拷进仓库。任务以 ~/.claude 里那份为准（应用读它），改完任务后跑一次再提交。
set -e
cd "$(dirname "$0")/.."
for t in prd-review-shadow ai-draft-runner ds-backlog-weekly; do
  cp ~/.claude/scheduled-tasks/$t/SKILL.md scheduled-task/$t.md
done
git --no-pager diff --stat -- scheduled-task/ || true
