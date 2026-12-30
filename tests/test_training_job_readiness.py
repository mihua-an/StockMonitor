"""The automatic training waits for the STK day session to be materialized WHOLE -- the session owner's settled
notice (output/materialization_jobs/settled/shioaji.json, published once STK and IDX both ended) says
materialized -- not for the first partition with a manifest: a session materialized at 13:34 missed the 14:30
after-hours print, and partitions appear one instrument at a time."""
from __future__ import annotations

import json

from service.analysis.online_training import job
from service.market.shared.materialization_jobs import publish_settled_session


def _settled(tmp_path, monkeypatch, *, date="2026-10-06", status="materialized"):
    root = tmp_path / "jobs"
    monkeypatch.setattr(job, "settled_sessions_path", lambda: root / "settled" / "shioaji.json")
    if status is not None:
        publish_settled_session(source="shioaji", market="STK", trading_date=date, session="DAY", status=status,
                                settled_at="2026-10-06T14:42:00+08:00", jobs_root=root)


def test_ready_only_when_the_owner_published_the_whole_stk_session_materialized(tmp_path, monkeypatch):
    _settled(tmp_path / "none", monkeypatch, status=None)
    assert job.session_materialized("2026-10-06") == (False, "2026-10-06 STK session not materialized yet (sealed after the after-hours match)")
    _settled(tmp_path / "older", monkeypatch, date="2026-10-05")
    assert job.session_materialized("2026-10-06")[0] is False, "the newest settled session is the day before"
    for status in ("failed", "no_input"):
        _settled(tmp_path / status, monkeypatch, status=status)
        ready, why = job.session_materialized("2026-10-06")
        assert not ready and status in why
    _settled(tmp_path / "ok", monkeypatch)
    assert job.session_materialized("2026-10-06") == (True, "materialized")


def test_days_settling_out_of_order_keep_the_newest(tmp_path, monkeypatch):
    """The App off for days: at the next start every closed day settles, in any order; the notice keeps the newest,
    whose training window already holds the older days."""
    root = tmp_path / "jobs"
    monkeypatch.setattr(job, "settled_sessions_path", lambda: root / "settled" / "shioaji.json")
    for day in ("2026-10-07", "2026-10-05", "2026-10-06"):
        publish_settled_session(source="shioaji", market="STK", trading_date=day, session="DAY", status="materialized",
                                settled_at="2026-10-08T08:00:00+08:00", jobs_root=root)
    assert job.settled_stk_day()["trading_date"] == "2026-10-07"


def test_an_auto_run_on_a_day_not_yet_settled_is_not_ready(tmp_path, monkeypatch):
    _settled(tmp_path, monkeypatch, date="2026-10-05")
    monkeypatch.setattr(job, "training_root", lambda: tmp_path / "training")
    monkeypatch.setattr(job, "load_config", lambda: {"schema": "model-training-v1"})
    import types

    import config.feature_settings
    import service.analysis.online_training.dataset as dataset

    monkeypatch.setattr(config.feature_settings, "SHIOAJI_FEATURES", types.SimpleNamespace(model_training=True))

    monkeypatch.setattr(dataset, "available_dates", lambda root, shards, **_: ["2026-10-05", "2026-10-06"])  # one manifest is enough
    result = job.Job(mode="auto", job_id="t", trading_date="2026-10-06", hist_root=tmp_path).run()
    assert result["state"] == "NOT_READY" and "not materialized yet" in result["reason"]


def test_the_auto_schedule_is_the_training_domains_own_ledger(tmp_path, monkeypatch):
    # Every auto attempt is recorded when it starts and when it ends; a later attempt for the same date is a recorded
    # training.auto_retry.
    from datetime import datetime, timezone

    monkeypatch.setattr(job, "training_root", lambda: tmp_path)
    emitted = []

    class Emitter:
        def emit(self, **event):
            emitted.append(event)

    import service.platform.remediation as remediation
    monkeypatch.setattr(remediation, "emitter", lambda: Emitter())
    start = datetime(2026, 10, 6, 6, 40, tzinfo=timezone.utc)
    assert job.begin_auto_attempt("2026-10-06", "t1", now=start) == {}
    entry = job.read_schedule()
    assert (entry["attempts"], entry["state"], entry["next_due_at"]) == (1, "RUNNING", None)
    job.end_auto_attempt("2026-10-06", {"state": "NOT_READY", "reason": "not committed"})
    assert job.read_schedule()["state"] == "WAITING"
    assert job.read_schedule()["next_due_at"] is None, "NOT_READY waits for the next settled notice, not a clock"
    previous = job.begin_auto_attempt("2026-10-06", "t1", now=start)
    assert previous["last_result"]["state"] == "NOT_READY" and job.read_schedule()["attempts"] == 2
    entry = job.end_auto_attempt("2026-10-06", {"state": "SUCCEEDED"})
    job._record_auto_retry("2026-10-06", previous, {"state": "SUCCEEDED"}, entry["attempts"])
    assert job.read_schedule()["state"] == "DONE"
    assert [(e["mechanism_id"], e["trigger_reason"], e["outcome"], e["attempt"]) for e in emitted] == [
        ("training.auto_retry", "not_ready", "succeeded", 2)]


def test_a_failure_is_retried_after_it_ended_and_only_so_many_times(tmp_path, monkeypatch):
    # An attempt that ran two hours and was ended was due again at once (counted from its start), and there was no limit
    # (nine attempts on 12-24).
    from datetime import datetime, timedelta, timezone

    monkeypatch.setattr(job, "training_root", lambda: tmp_path)
    auto = job.load_config()["auto"]
    start = datetime(2026, 10, 6, 6, 40, tzinfo=timezone.utc)
    for failure in range(1, auto["max_failures"] + 1):
        job.begin_auto_attempt("2026-10-06", f"auto-{failure}", now=start)
        end = start + timedelta(hours=2)
        # Stopped with the App is no failure: it goes on at once and counts for nothing.
        entry = job.end_auto_attempt("2026-10-06", {"state": "INTERRUPTED"}, now=end)
        assert (entry["state"], entry["next_due_at"], entry["failures"]) == ("WAITING", end.isoformat(timespec="seconds"), failure - 1)
        job.begin_auto_attempt("2026-10-06", f"auto-{failure}b", now=end)
        entry = job.end_auto_attempt("2026-10-06", {"state": "TIMED_OUT", "reason": "no progress for 15 minutes"}, now=end)
        due = (end + timedelta(minutes=auto["retry_minutes"])).isoformat(timespec="seconds")
        last = failure == auto["max_failures"]
        assert (entry["state"], entry["next_due_at"], entry["failures"]) == (("GAVE_UP", None, failure) if last else ("WAITING", due, failure))
        start = end + timedelta(minutes=auto["retry_minutes"])
    assert job.begin_auto_attempt("2026-10-07", "auto-n", now=start) == {} and job.read_schedule()["failures"] == 0, "per date"


def test_the_end_of_a_job_ended_by_force_is_recorded_for_it(tmp_path, monkeypatch, capsys):
    import os

    import service.platform.remediation as remediation
    from service.platform.process_observer import process_created_epoch_ns

    emitted = []
    monkeypatch.setattr(job, "training_root", lambda: tmp_path)
    monkeypatch.setattr(remediation, "emitter", lambda: type("E", (), {"emit": lambda _s, **e: emitted.append(e), "flush": lambda _s, _t: True})())

    def killed(job_id, **process):
        previous = job.begin_auto_attempt("2026-10-06", job_id)
        status = {"job_id": job_id, "state": "RUNNING", "finished_at": None, "updated_at": "2026-10-06T07:00:00+00:00",
                  "log": [{"step": "train 3m_up", "started_at": "2026-10-06T06:59:00+00:00", "ended_at": None}], "pid": os.getpid(), "pid_created_ns": 1, **process}
        job._write(tmp_path / "status.json", status)
        return previous

    record = lambda job_id, state="TIMED_OUT": job.main(["--record-end", state, "--job-id", job_id, "--reason", "no progress for 15 minutes"])  # noqa: E731
    killed("auto-1")
    assert record("auto-1") == 0
    status, entry = job.read_status(), job.read_schedule()
    assert (status["state"], status["reason"], bool(status["finished_at"])) == ("TIMED_OUT", "no progress for 15 minutes", True)
    assert status["log"][-1]["ended_at"] == "2026-10-06T07:00:00+00:00", "its last sign of life"
    assert (entry["state"], entry["last_result"]["state"], entry["failures"]) == ("WAITING", "TIMED_OUT", 1) and entry["next_due_at"]
    assert not emitted, "a first attempt is no retry"
    assert record("auto-1") == 0 and job.read_schedule() == entry and job.read_status() == status, "recorded once"
    killed("auto-2")
    assert record("auto-2", "INTERRUPTED") == 0
    assert [(e["trigger_reason"], e["outcome"], e["attempt"]) for e in emitted] == [("timed_out", "failed", 2)]
    # A job that still runs is not ended on paper.
    killed("auto-3", pid_created_ns=process_created_epoch_ns(os.getpid()))
    capsys.readouterr()
    assert record("auto-3") == 1 and "still running" in capsys.readouterr().out
    assert job.read_status()["state"] == job.read_schedule()["state"] == "RUNNING"


def test_a_status_that_cannot_be_written_does_not_end_the_training(tmp_path, monkeypatch):
    # 12-24: one progress line hit WinError 32 (another program held status.json) and the whole run was thrown away.
    monkeypatch.setattr(job, "training_root", lambda: tmp_path)
    monkeypatch.setattr(job, "PROGRESS_WRITE_SECONDS", 0.0)
    recorded = []
    monkeypatch.setattr(job, "record_failure", lambda _log, what, exc: recorded.append((what, str(exc))))
    real, held = job._write, {"on": True}

    def write(path, payload):
        if held["on"]:
            raise PermissionError(32, "the file is being used by another process")
        real(path, payload)

    monkeypatch.setattr(job, "_write", write)
    running = job.Job(mode="manual", job_id="m1", hist_root=tmp_path)
    for step in ("checking", "split", "train 3m_up"):
        running._progress(step)
    assert len(recorded) == 3, "every failure recorded"
    held["on"] = False
    running._progress("train 3m_up", 1, 10)
    assert job.read_status()["step"] == "train 3m_up" and [e["step"] for e in job.read_status()["log"]] == ["checking", "split", "train 3m_up"]
    held["on"] = True
    assert running._finish("SUCCEEDED")["ok"] is True, "the result still reaches Health, which has the end recorded"
    assert len(recorded) == 4


def test_progress_within_a_step_is_written_every_few_seconds(tmp_path, monkeypatch):
    monkeypatch.setattr(job, "training_root", lambda: tmp_path)
    writes = []
    monkeypatch.setattr(job, "_write", lambda _path, payload: writes.append((payload["step"], json.dumps(payload["log"][-1].get("detail")))))
    running = job.Job(mode="manual", job_id="m1", hist_root=tmp_path)
    for done in range(300):
        running._progress("train 3m_up lightgbm", 0, 10, {"fit": [done, 300]})
    running._progress("train 3m_down")
    assert [w[0] for w in writes] == ["train 3m_up lightgbm", "train 3m_down"], "a new step is written at once"
    assert running.status["log"][0]["detail"] == {"fit": [299, 300]}, "nothing of the step is lost"


def test_a_damaged_ledger_is_never_read_as_nothing_recorded(tmp_path, monkeypatch, capsys):
    """state.json / schedule.json are the domain's own ledgers: a damaged one stops the job (FAILED, file untouched)
    instead of resetting the attempt count or retraining a date already trained."""
    import pytest

    monkeypatch.setattr(job, "training_root", lambda: tmp_path)
    assert job.read_state() == {} and job.read_schedule() == {}, "absent is nothing recorded yet"
    schedule = tmp_path / "schedule.json"
    schedule.write_text('{"trading_date": "2026-10-06", "attem', encoding="utf-8")
    with pytest.raises(job.TrainingLedgerCorrupt):
        job.read_schedule()
    (tmp_path / "state.json").write_text("[1]", encoding="utf-8")
    with pytest.raises(job.TrainingLedgerCorrupt):
        job.read_state()
    assert job.main(["--mode", "auto", "--job-id", "t1", "--security-master", "master.csv", "--trading-date", "2026-10-06"]) == 0
    result = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert result["state"] == "FAILED" and "schedule ledger damaged" in result["error"]
    assert schedule.read_text(encoding="utf-8") == '{"trading_date": "2026-10-06", "attem', "the damaged ledger is kept"


def test_a_broken_remediation_pipe_does_not_turn_a_finished_job_into_a_runner_failure(tmp_path, monkeypatch, capsys):
    """The retry's remediation record runs after the job finished: when the emitter fails, the job still prints its
    terminal result (SUCCEEDED here) with the failure noted, and exits 0 (R14-14)."""
    from datetime import datetime, timezone

    monkeypatch.setattr(job, "training_root", lambda: tmp_path)
    job.begin_auto_attempt("2026-10-06", "t1", now=datetime(2026, 10, 6, 6, 40, tzinfo=timezone.utc))
    job.end_auto_attempt("2026-10-06", {"state": "NOT_READY", "reason": "not committed"})
    monkeypatch.setattr(job.Job, "run", lambda self: self._finish("SUCCEEDED", result={"trained": ["a"]}))

    import service.platform.remediation as remediation

    def broken():
        raise OSError("pipe broken")
    monkeypatch.setattr(remediation, "emitter", broken)
    assert job.main(["--mode", "auto", "--job-id", "t2", "--security-master", "master.csv", "--trading-date", "2026-10-06"]) == 0
    result = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert result["state"] == "SUCCEEDED" and result["ok"] is True
    assert "pipe broken" in result["remediation"]
    assert result["schedule"]["state"] == "DONE"
