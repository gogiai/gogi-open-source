# tradingagentgogi

## Chat history

Chat requests use the session summary, the latest three completed user/assistant exchanges, and the new prompt. MCP tool calls and results remain in-flight for their request; tool names continue to be recorded in system logs.

Final assistant replies are JSON objects with a user-facing `message` and optional structured `data`. The `/api/chat/sessions` endpoints provide session listing, details, paginated messages, rename, and delete operations.

`llm_io.txt` records the content sent to chat, rolling-summary, and autonomous wake-up LLM calls, including prompts, tool schemas, and sanitized tool results. It does not record LLM outputs or raw MCP transport responses. The log may contain private conversation and tool-result data, so keep it private; Git ignores the file.

Deleting a strategy removes its configuration but preserves its historical action records.

Chat tool schemas are revealed immediately when needed. The assistant invokes tools directly without asking for confirmation beforehand, only asking a plain-language clarification when the user's intent is genuinely unclear or missing required parameters.

## Strategy execution rules

Local strategies persist user-selected BUY/SELL behavior in the `strategy_rules.execution_rules`
JSONB field. The `continuous_trend` mode evaluates configured bullish and bearish conditions on
each wake-up; `user_defined_amounts` applies the configured per-side amount and unit. Wake-ups
consider matching positions as strategy context, but do not block either trade side solely based
on position presence. Trade requests are sent through Execute Trade and the returned broker
response is retained with the strategy action, including broker rejections.
Local strategies also require a duration choice: run for a positive number of minutes, or keep
running until the user stops it. Timed strategies persist an expiry timestamp, do not submit
orders after it, and are disabled on the next scheduler check, with a final expiry check
immediately before an order is sent.

Configure rolling summaries with:

- `SUMMARY_TOKEN_THRESHOLD` (default: `1500`; estimated token count uses roughly four characters per token). Exceeding it closes the session and routes the next prompt into a fresh session.
- `SUMMARY_MODEL` (optional; defaults to the configured chat model).
- `SUMMARY_API_KEY` (optional; defaults to the configured chat model's API key).

For Anthropic models, enable LiteLLM prompt caching in the deployment environment with
`LITELLM_ENABLE_ANTHROPIC_PROMPT_CACHING=true`. Chat requests mark the stable system
prompt as ephemeral-cacheable and log provider-reported cached prompt tokens in
`llm_io.txt`; verify cache hits there after the first request.
