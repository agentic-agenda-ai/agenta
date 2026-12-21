"""Exercise the real CLI checker without installing or calling a model."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CHECK = Path(__file__).with_name("check-codex-schema-drift.py")


class SchemaDrift(unittest.TestCase):
    def test_cli_exit_codes(self):
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run(["codex", "app-server", "generate-json-schema", "--out", folder],
                           check=True, timeout=30)

            def check(expected, text):
                result = subprocess.run([sys.executable, CHECK, "--schema-dir", folder],
                                        capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
                self.assertIn(text, result.stdout)

            check(0, "Clean")
            path = Path(folder, "v2/ItemCompletedNotification.json")
            doc = json.loads(path.read_text())
            branches = doc["definitions"]["ThreadItem"]["oneOf"]
            fields = next(b["properties"] for b in branches
                          if "agentMessage" in b["properties"]["type"]["enum"])
            fields["quickActions"] = {"type": "array", "items": {"type": "string"}}
            path.write_text(json.dumps(doc))
            check(1, "New Unregistered - items.agentMessage.quickActions")
            # A breaking change wins even when additive changes coexist.
            fields["text"] = {"type": "integer"}
            path.write_text(json.dumps(doc))
            check(2, "Breaking - items.agentMessage.text changed")
            fields["text"] = {"type": "string"}
            path.write_text(json.dumps(doc))
            title = doc["definitions"]["AsyncUserInputQuestion"]["properties"]["title"]
            title["type"] = "integer"
            path.write_text(json.dumps(doc))
            check(2, "AsyncUserInputQuestion.fields.title.type changed")
            title["type"] = "string"
            phases = doc["definitions"]["MessagePhase"]["oneOf"]
            phase = next(p for p in phases if "final_answer" in p["enum"])
            phase["enum"] = ["renamed"]
            path.write_text(json.dumps(doc))
            check(2, "Breaking - removed agentMessageRefs.MessagePhase.oneOf.final_answer")
            phase["enum"] = ["final_answer"]
            path.write_text(json.dumps(doc))
            requests = Path(folder, "ServerRequest.json")
            doc = json.loads(requests.read_text())
            questions = doc["definitions"]["ToolRequestUserInputParams"]["properties"]
            original = questions["questions"]
            questions["questions"] = {"type": "string"}
            requests.write_text(json.dumps(doc))
            check(2, "ToolRequestUserInputParams.fields.questions.type changed")
            questions["questions"] = original
            doc["oneOf"].pop()
            requests.write_text(json.dumps(doc))
            check(2, "Breaking - removed requests.")


if __name__ == "__main__":
    unittest.main()
