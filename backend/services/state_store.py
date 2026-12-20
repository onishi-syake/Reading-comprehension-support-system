"""読解中の状態をディスクに保存し、サーバーが再起動したときに読み戻す。

実験の途中の状態（協力者ごとの進み具合と、読解中のセッション）はメモリにしかないため、
サーバーが止まると、その時点で読解中の協力者の回が最初からやり直しになる。
そこで、数秒ごとと停止の直前に状態をファイルに書き、起動したときに読み戻す。
STATE_DIR（環境変数）が空のときは何もしない（手元での開発）。

保存しないもの：進行中の生成（asyncio のタスクや StreamJob）。読み戻した後に画面がつなぎ直すと、
生成し終えていないものは最初から生成し直される。生成し終えたものは結果を保存して読み戻す。
"""
import asyncio
import json
import os
import time
from pathlib import Path
from typing import Callable, Dict, Optional

from services.llm_stream import StreamJob

STATE_DIR = os.getenv("STATE_DIR", "")
SAVE_INTERVAL = 5  # 秒

# セッションのうち、そのまま JSON にできる項目
SESSION_PLAIN_KEYS = [
    "created_at", "pdf_content", "participant_id", "paper_filename", "round", "order_no", "condition",
    "current_concepts", "concept_supplements", "knowledge_graph", "user_knowledge", "concept_depth",
    "fundamental_concepts", "issued_questions", "prerequisite_text", "chat_history", "gpt_history",
    "prereq_processed",
]
# 生成し終えた結果を保存する StreamJob の項目
SESSION_JOB_KEYS = ["prerequisite_job", "comparison_job_simplify", "comparison_job_summarize"]


def _state_file() -> Optional[Path]:
    return Path(STATE_DIR) / "state.json" if STATE_DIR else None


def _dump_session(session: dict) -> dict:
    out = {k: session[k] for k in SESSION_PLAIN_KEYS if k in session}
    out["checked_concepts"] = sorted(session.get("checked_concepts", set()))
    # 専門用語の抽出が済んでいるか（済んでいれば、読み戻した後に抽出し直さない）
    task = session.get("extract_task")
    out["extracted"] = bool(task is not None and task.done() and not task.cancelled()
                            and task.exception() is None)
    jobs = {}
    for key in SESSION_JOB_KEYS:
        job = session.get(key)
        if job is not None and job.done and not job.error:
            jobs[key] = {"text": job.text, "result": job.result}
    out["finished_jobs"] = jobs
    return out


def _restore_session(data: dict) -> dict:
    session = {k: data[k] for k in SESSION_PLAIN_KEYS if k in data}
    session["checked_concepts"] = set(data.get("checked_concepts", []))
    session["pending_tasks"] = []
    session.setdefault("current_concepts", {})
    if data.get("extracted"):
        fut = asyncio.get_event_loop().create_future()
        fut.set_result(session["current_concepts"])
        session["extract_task"] = fut
    for key, job_data in data.get("finished_jobs", {}).items():
        session[key] = StreamJob.finished(job_data["text"], job_data["result"])
    return session


def snapshot(sessions: Dict[str, dict], experiment_state) -> dict:
    return {
        "saved_at": time.time(),
        "sessions": {sid: _dump_session(s) for sid, s in sessions.items()},
        "orders": experiment_state.orders,
        "participants": experiment_state.participants,
    }


def save(sessions: Dict[str, dict], experiment_state) -> bool:
    """状態をファイルに書く。途中で止まっても壊れたファイルを残さないよう、別名に書いてから置き換える"""
    path = _state_file()
    if path is None:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(snapshot(sessions, experiment_state), ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)
    return True


def load(sessions: Dict[str, dict], experiment_state,
         resume_prerequisites: Callable[[str, str], None]) -> int:
    """保存した状態を読み戻す。読み戻したセッションの数を返す。
    resume_prerequisites(session_id, concept)：前提概念の生成が終わる前に止まった概念の生成をやり直す"""
    path = _state_file()
    if path is None or not path.exists():
        return 0
    data = json.loads(path.read_text(encoding="utf-8"))
    for sid, s in data.get("sessions", {}).items():
        sessions[sid] = _restore_session(s)
    experiment_state.orders.update(data.get("orders", {}))
    experiment_state.participants.update(data.get("participants", {}))

    # 「いいえ」と回答した概念のうち、前提概念の生成が終わる前に止まったものは生成し直す
    for sid, s in sessions.items():
        if "prerequisite_text" in s:
            continue  # 前提知識文まで済んでいる
        done = set(s.get("prereq_processed", []))
        for k in s.get("user_knowledge", []):
            if not k["understands"] and k["concept"] not in done:
                resume_prerequisites(sid, k["concept"])
    print(json.dumps({"state_restored": {"sessions": len(data.get("sessions", {})),
                                         "participants": len(data.get("participants", {})),
                                         "saved_at": data.get("saved_at")}}), flush=True)
    return len(data.get("sessions", {}))


async def save_loop(sessions: Dict[str, dict], experiment_state) -> None:
    """数秒ごとに状態を書く。前回から変わっていなければ書かない"""
    last = None
    while True:
        await asyncio.sleep(SAVE_INTERVAL)
        try:
            snap = json.dumps(snapshot(sessions, experiment_state) | {"saved_at": 0}, ensure_ascii=False)
            if snap != last:
                save(sessions, experiment_state)
                last = snap
        except Exception as e:
            print(json.dumps({"state_save_error": str(e)}, ensure_ascii=False), flush=True)
