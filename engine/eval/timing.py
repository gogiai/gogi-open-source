from contextlib import contextmanager
from collections import OrderedDict
from time import perf_counter
from typing import Any, Callable, Iterator, Optional


class EvaluationTimer:
    def __init__(
        self,
        flow: str,
        *,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        clock: Callable[[], float] = perf_counter,
        printer: Callable[[str], None] = print,
    ):
        self.flow = flow
        self.agent_id = agent_id
        self.session_id = session_id
        self._clock = clock
        self._printer = printer
        self._started_at = clock()
        self._phases: OrderedDict[str, list[float]] = OrderedDict()
        self._llm_usage: OrderedDict[str, tuple[int, int]] = OrderedDict()

    @contextmanager
    def phase(self, name: str) -> Iterator[None]:
        started_at = self._clock()
        try:
            yield
        finally:
            self._record(name, self._clock() - started_at)

    def _record(self, name: str, elapsed: float) -> None:
        self._phases.setdefault(name, []).append(elapsed)

    def record_llm_usage(self, call_name: str, response: Any) -> None:
        usage = getattr(response, "usage", None)
        if usage is None and isinstance(response, dict):
            usage = response.get("usage")
        if usage is None:
            return

        if isinstance(usage, dict):
            input_tokens = usage.get("prompt_tokens", usage.get("input_tokens", 0))
            output_tokens = usage.get("completion_tokens", usage.get("output_tokens", 0))
        else:
            input_tokens = getattr(usage, "prompt_tokens", getattr(usage, "input_tokens", 0))
            output_tokens = getattr(
                usage,
                "completion_tokens",
                getattr(usage, "output_tokens", 0),
            )

        self._llm_usage[call_name] = (
            int(input_tokens or 0),
            int(output_tokens or 0),
        )

    def print_summary(self) -> None:
        context = f"agent={self.agent_id or '-'}"
        if self.session_id:
            context += f" session={self.session_id}"

        self._printer(f"[Eval][{self.flow}] TOTAL {self._clock() - self._started_at:.3f}s ({context})")
        for name, durations in self._phases.items():
            total = sum(durations)
            count = len(durations)
            usage = self._llm_usage.get(name)
            token_text = ""
            if usage:
                token_text = f" | input_tokens={usage[0]} output_tokens={usage[1]}"
            if count == 1:
                self._printer(f"[Eval][{self.flow}]   {name}: {total:.3f}s{token_text}")
            else:
                average = total / count
                self._printer(
                    f"[Eval][{self.flow}]   {name}: {total:.3f}s "
                    f"(count={count}, avg={average:.3f}s){token_text}"
                )

        if self._llm_usage:
            input_tokens = sum(value[0] for value in self._llm_usage.values())
            output_tokens = sum(value[1] for value in self._llm_usage.values())
            self._printer(
                f"[Eval][{self.flow}] TOKENS "
                f"input={input_tokens} output={output_tokens} "
                f"total={input_tokens + output_tokens}"
            )
