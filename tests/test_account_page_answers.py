"""The answers the renderer's 帳務中心 tests draw from are what the ledger service answers today."""
import json

from tests.support.account_page_answers import FIXTURE, answers


def test_the_renderers_fixture_is_what_the_service_answers():
    recorded = json.loads(FIXTURE.read_text(encoding="utf-8"))
    current = json.loads(json.dumps(answers()))
    assert sorted(recorded) == sorted(current)
    for read, answer in current.items():
        assert recorded[read] == answer, f"{read}: run python -m tests.support.account_page_answers"
