import io
import json
import unittest

from scripts.fetch_lichess_direct import extract_records, select_record


class FetchDirectTests(unittest.TestCase):
    def test_selects_deepest_single_pv_and_writes_unique_jsonl(self):
        first = {
            "fen": "4k3/8/8/8/8/8/4P3/4K3 w - -",
            "evals": [
                {"depth": 20, "pvs": [{"cp": 30}]},
                {"depth": 25, "pvs": [{"cp": 40}]},
                {"depth": 30, "pvs": [{"cp": 50}, {"cp": 20}]},
            ],
        }
        second = {"fen": "4k3/8/8/8/8/8/3P4/4K3 b - -",
                  "evals": [{"depth": 28, "pvs": [{"mate": -3}]}]}
        self.assertEqual(select_record(first, 12)["evals"][0]["depth"], 25)
        output = io.StringIO()
        lines = [json.dumps(row) + "\n" for row in [first, first, second]]
        scanned, saved = extract_records(lines, output, count=2, every=1)
        self.assertEqual((scanned, saved), (3, 2))
        records = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(len(records), 2)
        self.assertEqual(records[1]["evals"][0]["pvs"][0]["mate"], -3)

    def test_reuses_saved_positions_without_duplicates(self):
        saved = {"fen": "4k3/8/8/8/8/8/4P3/4K3 w - -",
                 "evals": [{"depth": 25, "pvs": [{"cp": 40}]}]}
        new = {"fen": "4k3/8/8/8/8/8/3P4/4K3 b - -",
               "evals": [{"depth": 28, "pvs": [{"cp": 60}]}]}
        output = io.StringIO()
        scanned, count = extract_records([json.dumps(saved), json.dumps(new)], output,
                                         count=2, every=1, initial_records=[saved])
        self.assertEqual((scanned, count), (2, 2))
        self.assertEqual(len(output.getvalue().splitlines()), 2)


if __name__ == "__main__":
    unittest.main()
