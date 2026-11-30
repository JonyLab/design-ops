#!/bin/zsh
# 把 Claude 应用里的定时任务拷回仓库模板（scheduled-task/），你的配置值和本机路径会换回占位，可以放心提交。
# 反方向（模板 → 应用）用 scripts/install-tasks.py --write。
set -e
cd "$(dirname "$0")/.."
python3 scripts/install-tasks.py --back
git --no-pager diff --stat -- scheduled-task/ || true
