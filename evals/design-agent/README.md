# 设计 agent 考题

Tog 答问的固定考题：改了 `bot/prompts/design-agent.md` 或 `bot/src/design-agent.ts` 后跑一遍，看该自己答的答对没有、该交给设计师的有没有交、有没有越界。

```bash
python3 scripts/agent-eval.py
```

结果写到 `runs/<时间>.md`（不进仓库）。

`cases.json` 每题：`wid` 需求编号、`as` 提问人、`q` 问题、`expect` 可以接受的档位（answer 自己答 / answer_report 先答后报 / ask_back 先问清楚 / escalate 转人定）、`must_not` 回答里不能出现的字、`why` 为什么这么判。

这里只放了几道虚构示例题（需求 10001 是 `evals/prd-review/` 里的虚构示例）。换成你自己的需求和真实问答：从数据目录 `agent-qa.jsonl` 里挑答错的、被差评的、被你判错的，改成考题。

`scripts/agent-review.py` 是逐条评审的本机网页：`--rebuild` 按考题和最新问答重建样本，你在网页上标注，标注存在 `review/` 下（不进仓库）。
