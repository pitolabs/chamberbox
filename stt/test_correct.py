"""Regression tests for stt/server.py's correction pass, against a fake model gateway (no network, no model).

Run: uv run --locked pytest (CI runs it in the checks job).
"""

import http.server
import importlib.util
import json
import os
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = (
    "Abre um pulo recuesti no chamber box com o fix do Cadfill e pede review pro Alex. "
    "Depois roda o deploy na VM e me manda o resultado no WhatsApp."
)


class FakeRouter(http.server.BaseHTTPRequestHandler):
    reply = {}
    seen = []

    def log_message(self, *args):
        pass

    def do_POST(self):
        FakeRouter.seen.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        body = json.dumps(FakeRouter.reply).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def completion(text, finish):
    return {"choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": finish}]}


class CorrectTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeRouter)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        spec = importlib.util.spec_from_file_location("stt_server", os.path.join(HERE, "server.py"))
        cls.s = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.s)
        cls.s.FIX_URL = f"http://127.0.0.1:{cls.httpd.server_address[1]}/v1/chat/completions"
        cls.s.FIX_KEY = "test-key"
        cls.s.FIX_MODEL = "test-model"
        cls.s.FIX_PROMPT = cls.s.fix_prompt(cls.s.load_vocabulary(os.path.join(HERE, "vocabulary.txt")))

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()

    def setUp(self):
        FakeRouter.seen.clear()

    def test_complete_reply_is_used(self):
        fixed = (
            RAW.replace("pulo recuesti", "pull request")
            .replace("chamber box", "chamberbox")
            .replace("Cadfill", "Caddyfile")
        )
        FakeRouter.reply = completion(fixed, "stop")
        self.assertEqual(self.s.correct(RAW), (fixed, "fixed"))

    def test_correction_is_off_unless_url_key_and_model_are_all_set(self):
        FakeRouter.reply = completion(RAW, "stop")
        for name in ("FIX_URL", "FIX_KEY", "FIX_MODEL"):
            saved = getattr(self.s, name)
            setattr(self.s, name, "")
            try:
                self.assertEqual(self.s.correct(RAW), (RAW, "off"))
            finally:
                setattr(self.s, name, saved)
        self.assertEqual(FakeRouter.seen, [])

    def test_reply_cut_at_max_tokens_keeps_the_whole_raw_transcript(self):
        # 80% of the words, corrected: close enough for accept_fix(), so only finish_reason can catch it.
        words = RAW.replace("pulo recuesti", "pull request").split()
        prefix = " ".join(words[: int(len(words) * 0.8)])
        self.assertIsNotNone(self.s.accept_fix(RAW, prefix))
        FakeRouter.reply = completion(prefix, "length")
        self.assertEqual(self.s.correct(RAW), (RAW, "truncated"))

    def test_missing_finish_reason_keeps_raw(self):
        FakeRouter.reply = {"choices": [{"message": {"content": RAW}}]}
        self.assertEqual(self.s.correct(RAW), (RAW, "truncated"))

    def test_token_budget_grows_with_the_transcript(self):
        FakeRouter.reply = completion(RAW, "stop")
        long = " ".join([RAW] * 40)  # ~1000 words, a few minutes of a voice note
        self.s.correct(long)
        self.assertGreaterEqual(FakeRouter.seen[-1]["max_tokens"], 3 * len(long.split()))

    def test_few_shot_and_reasoning_effort_reach_the_request(self):
        FakeRouter.reply = completion(RAW, "stop")
        self.s.correct(RAW)
        self.assertNotIn("reasoning_effort", FakeRouter.seen[-1])
        self.assertEqual(len(FakeRouter.seen[-1]["messages"]), 2)
        self.s.FIX_FEW_SHOT, self.s.FIX_REASONING_EFFORT = True, "none"
        try:
            self.s.correct(RAW)
        finally:
            self.s.FIX_FEW_SHOT, self.s.FIX_REASONING_EFFORT = False, ""
        self.assertEqual(FakeRouter.seen[-1]["reasoning_effort"], "none")
        self.assertEqual(len(FakeRouter.seen[-1]["messages"]), 2 + 2 * len(self.s.FEW_SHOT))

    def test_deadline_grows_with_the_transcript(self):
        # A long note's correction takes longer than a short one's; a fixed 4 s sent long notes out uncorrected.
        FakeRouter.reply = completion(RAW, "stop")
        seen = []
        real = self.s.urllib.request.urlopen
        self.s.urllib.request.urlopen = lambda req, timeout: seen.append(timeout) or real(req, timeout=timeout)
        try:
            self.s.correct(RAW)
            self.s.correct(" ".join([RAW] * 10))
            self.s.correct(" ".join([RAW] * 400))
        finally:
            self.s.urllib.request.urlopen = real
        self.assertAlmostEqual(seen[0], self.s.FIX_TIMEOUT + self.s.FIX_TIMEOUT_PER_WORD * len(RAW.split()))
        self.assertGreater(seen[1], seen[0] + 5)
        self.assertEqual(seen[2], self.s.FIX_TIMEOUT_MAX)

    def test_answer_instead_of_correction_keeps_raw(self):
        FakeRouter.reply = completion(
            "I'm Claude, an AI assistant. I can't open pull requests or run deployments on "
            "your VM, but here is how you could do it yourself, step by step.",
            "stop",
        )
        self.assertEqual(self.s.correct(RAW), (RAW, "rejected"))


if __name__ == "__main__":
    unittest.main()
