import unittest

from eval.timing import EvaluationTimer


class EvaluationTimerTests(unittest.TestCase):
    def test_prints_total_and_aggregated_phase_times(self):
        ticks = iter([10.0, 11.0, 12.0, 13.0, 14.0, 15.0])
        output = []

        timer = EvaluationTimer(
            "chat",
            agent_id="agent-1",
            session_id="session-1",
            clock=lambda: next(ticks),
            printer=output.append,
        )
        with timer.phase("llm_call_1"):
            pass
        timer.record_llm_usage(
            "llm_call_1",
            {"usage": {"prompt_tokens": 120, "completion_tokens": 35}},
        )
        with timer.phase("llm_call_1"):
            pass
        timer.print_summary()

        self.assertEqual(
            output,
            [
                "[Eval][chat] TOTAL 5.000s (agent=agent-1 session=session-1)",
                "[Eval][chat]   llm_call_1: 2.000s (count=2, avg=1.000s) "
                "| input_tokens=120 output_tokens=35",
                "[Eval][chat] TOKENS input=120 output=35 total=155",
            ],
        )


if __name__ == "__main__":
    unittest.main()
