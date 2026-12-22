from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import List, Dict, Optional
import os
import time
import asyncio
from dotenv import load_dotenv
from openai import AsyncOpenAI

from services.pdf_processor import DocumentProcessor
from services.knowledge_estimator import KnowledgeEstimator
from services.prerequisite_generator import PrerequisiteGenerator
from services.knowledge_graph_logger import KnowledgeGraphLogger
from services.comparison_generator import ComparisonGenerator
from services.llm_config import LLM_MODEL
from services.llm_stream import StreamJob, complete
from services import experiment_plan
from services.experiment_plan import state as experiment_state
from services import state_store

load_dotenv()

# 環境変数を読んでから作る（Drive の認証情報を使うため）
from services.experiment_recorder import recorder

app = FastAPI(title="読解支援システム")

# CORS設定（フロントエンドとの通信用）
ALLOWED_ORIGINS = os.getenv("ALLOWED_ORIGINS", "http://localhost:3000,http://localhost:3001").split(",")
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# グローバルセッションストレージ（本番環境ではRedisなど使用）
SESSION_TTL = 86400  # 24時間（秒）
SESSION_EXPIRED_MESSAGE = "セッションが切れました。お手数ですが、最初からやり直してください。"
sessions: Dict[str, dict] = {}

def cleanup_expired_sessions():
    """期限切れセッションを削除"""
    now = time.time()
    expired = [sid for sid, s in sessions.items() if now - s.get("created_at", 0) > SESSION_TTL]
    for sid in expired:
        del sessions[sid]

def create_session(text: str, participant_id: str, paper_filename: str, **extra) -> str:
    """論文の本文からセッションを作り、セッションIDを返す（アップロードと実験の回の開始で共通）"""
    import uuid
    session_id = str(uuid.uuid4())
    cleanup_expired_sessions()
    sessions[session_id] = {
        "created_at": time.time(),
        "pdf_content": text,
        # 実験記録用（協力者IDは URL の pid から画面が送る）
        "participant_id": participant_id.strip(),
        "paper_filename": paper_filename,
        "current_concepts": {},
        "concept_supplements": {},
        "knowledge_graph": {},
        "user_knowledge": [],
        "concept_depth": {},
        "fundamental_concepts": [],
        "checked_concepts": set(),
        "pending_tasks": [],
        **extra,
    }
    return session_id


async def run_once(session: dict, key: str, make_coro):
    """同じセッションで同じ生成を1回だけ行う。2回目以降の呼び出し（再読み込み、同時の呼び出し）は
    1回目の結果を待って同じものを返す。失敗したときは次の呼び出しでやり直せるようにする"""
    task = session.get(key)
    if task is None:
        task = asyncio.ensure_future(make_coro())
        session[key] = task
    try:
        # 画面側の接続が切れても生成は続ける
        return await asyncio.shield(task)
    except Exception:
        if session.get(key) is task and task.done():
            session.pop(key, None)
        raise


# 知識グラフロガーのインスタンス
kg_logger = KnowledgeGraphLogger()

class SessionData(BaseModel):
    session_id: str

class AnswerConceptData(BaseModel):
    session_id: str
    concept: str
    understands: bool

class ChatData(BaseModel):
    session_id: str
    message: str

class ComparisonData(BaseModel):
    session_id: str
    task: str  # "simplify"（平易化）または "summarize"（要約）

@app.get("/")
async def root():
    return {"message": "読解支援システムAPI"}

@app.post("/upload-file")
async def upload_file(file: UploadFile = File(...), participant_id: str = Form("")):
    """PDF or Wordファイルをアップロードし、セッションIDを返す"""
    try:
        processor = DocumentProcessor()

        # ファイル形式チェック
        import os
        ext = os.path.splitext(file.filename or "")[1].lower()
        if ext not in DocumentProcessor.SUPPORTED_EXTENSIONS:
            raise HTTPException(
                status_code=400,
                detail=f"未対応のファイル形式です。対応形式: {', '.join(DocumentProcessor.SUPPORTED_EXTENSIONS)}"
            )

        result = await processor.extract_text(file)
        session_id = create_session(result["text"], participant_id, file.filename or "")

        message = "ファイルアップロード成功"
        if result["method"] == "ocr":
            message = "PDFに埋め込みテキストが見つからなかったため、OCRで文字認識を行いました。精度が低い場合があります。"

        return {"session_id": session_id, "message": message, "method": result["method"]}

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"ファイル処理エラー: {str(e)}")

@app.post("/extract-concepts")
async def extract_concepts(data: SessionData):
    """論文から専門概念を抽出"""
    try:
        session = sessions.get(data.session_id)
        if not session:
            raise HTTPException(status_code=404, detail=SESSION_EXPIRED_MESSAGE)

        async def extract():
            estimator = KnowledgeEstimator()
            concepts_dict = await estimator.extract_main_concepts(session["pdf_content"])

            session["current_concepts"] = concepts_dict
            session["concept_supplements"].update(concepts_dict)

            # 主要概念の深さを1に設定
            for concept in concepts_dict:
                session["concept_depth"][concept] = 1
            return concepts_dict

        # 実験で画面を開き直したときに抽出し直さない（抽出し直すと知識確認の途中の状態とずれる）
        concepts_dict = await run_once(session, "extract_task", extract)
        return {"concepts": list(concepts_dict.keys())}

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"概念抽出エラー: {str(e)}")

def _record_llm_failures(session_id: str, session: dict, estimator: KnowledgeEstimator) -> None:
    """未知概念検出で、やり直しても失敗した処理を記録シートに残す（動きは変えない）"""
    for process, concept, error in estimator.failures:
        recorder.record("llm_failure", session_id, session, "proposed",
                        process=process, concept=concept, error=error)
    estimator.failures.clear()


async def generate_prerequisites_in_background(session_id: str, concept: str):
    """理解されなかった概念の前提概念をバックグラウンドで生成する"""
    session = sessions.get(session_id)
    if not session:
        return
    estimator = KnowledgeEstimator()
    try:
        prerequisites = await estimator.update_knowledge_graph(
            concept,
            session["knowledge_graph"],
            session["pdf_content"],
            session["user_knowledge"],
            session["concept_supplements"],
            session["concept_depth"],
            list(session["current_concepts"])
        )
        kg_logger.log_graph_update(
            session_id,
            concept,
            prerequisites if prerequisites else [],
            action="add_prerequisites"
        )

        # 生成した前提概念の基礎概念判定も先にバックグラウンドで済ませておく
        # （質問取得時のLLM待ちをなくすため）
        checked = session.setdefault("checked_concepts", set())
        for prereq in prerequisites:
            normalized = estimator.normalizer.normalize_text(prereq)
            if normalized in checked:
                continue
            checked.add(normalized)
            if await estimator.is_fundamental(prereq):
                session["fundamental_concepts"].append(normalized)
    except Exception as e:
        print(f"前提概念生成エラー (concept={concept}): {e}")
        # やり直しても失敗した。この概念には前提概念が付かないまま知識確認が続く
        estimator.failures.append(("前提概念の生成", concept, str(e)))
    finally:
        # 生成を終えた概念（サーバーが再起動したときに、終えていないものだけ生成し直すため）
        session.setdefault("prereq_processed", []).append(concept)
        _record_llm_failures(session_id, session, estimator)


async def wait_for_next_prerequisites(session: dict):
    """進行中の前提概念生成のうち、どれか1つが終わるまで待機する。終わったものは一覧から外す。
    すべての完了を待つと、最後に始めた生成が終わるまで、先に終わった生成の前提概念も質問できない（12-21）"""
    running = [t for t in session.get("pending_tasks", []) if not t.done()]
    if running:
        await asyncio.wait(running, return_when=asyncio.FIRST_COMPLETED)
    session["pending_tasks"] = [t for t in session.get("pending_tasks", []) if not t.done()]


@app.post("/get-next-question")
async def get_next_question(data: SessionData):
    """次の知識確認質問を取得"""
    try:
        session = sessions.get(data.session_id)
        if not session:
            raise HTTPException(status_code=404, detail=SESSION_EXPIRED_MESSAGE)

        # 用語の抽出が済んでいないのに「質問は残っていない」と返すと、知識確認を飛ばして
        # 未知概念なしの前提知識文へ進んでしまう（12-18 に、抽出の失敗後に開き直して起きた）。抽出を先に済ませるよう求める
        if not session["current_concepts"]:
            raise HTTPException(status_code=409, detail="専門用語の抽出が済んでいません。ページを開き直してください。")

        estimator = KnowledgeEstimator()

        # まず現時点で回答可能な質問を探す（バックグラウンド生成を待たない）。
        # 主要概念や、生成済みの前提概念が残っていれば即座に返せる。
        question = await estimator.get_next_prerequisite_question(
            session["current_concepts"],
            session["knowledge_graph"],
            session["user_knowledge"],
            session["concept_supplements"],
            session["fundamental_concepts"],
            session.setdefault("checked_concepts", set())
        )

        # 回答可能な質問が無く、かつ前提概念生成が進行中の場合のみ、
        # 生成が1つ終わるたびに再度探索する（終わった生成の前提概念から、すぐに質問を出す）
        while question is None and session.get("pending_tasks"):
            await wait_for_next_prerequisites(session)
            question = await estimator.get_next_prerequisite_question(
                session["current_concepts"],
                session["knowledge_graph"],
                session["user_knowledge"],
                session["concept_supplements"],
                session["fundamental_concepts"],
                session.setdefault("checked_concepts", set())
            )

        # 質問を探す途中の基礎概念の判定で、やり直しても失敗したものを記録する
        _record_llm_failures(data.session_id, session, estimator)

        if question is None:
            return {"finished": True, "question": None}

        # 実験記録用に、質問を出した時刻と内容を控えておく（回答時に記録する）
        issued = session.setdefault("issued_questions", {})
        if question["concept"] not in issued:
            issued[question["concept"]] = {
                "issued_at": time.time(),
                "description": question.get("description", ""),
                "question_number": len(issued) + 1,
            }

        return {"finished": False, "question": question}

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"質問生成エラー: {str(e)}")

@app.post("/answer-concept")
async def answer_concept(data: AnswerConceptData):
    """ユーザーの知識回答を記録"""
    try:
        session = sessions.get(data.session_id)
        if not session:
            raise HTTPException(status_code=404, detail=SESSION_EXPIRED_MESSAGE)

        # ユーザーの知識を記録
        session["user_knowledge"].append({
            "concept": data.concept,
            "understands": data.understands
        })

        # 実験記録：知識確認の1問
        issued = session.get("issued_questions", {}).get(data.concept, {})
        depth = session.get("concept_depth", {}).get(data.concept)
        recorder.record(
            "knowledge_check", data.session_id, session, "proposed",
            concept=data.concept,
            description=issued.get("description", ""),
            understands=data.understands,
            question_number=issued.get("question_number"),
            depth=depth,
            is_main_concept=(depth == 1),
            # この概念を前提概念として持つ概念（主要概念なら空）
            parent_concepts=[parent for parent, prereqs in session.get("knowledge_graph", {}).items()
                             if data.concept in prereqs],
            response_seconds=round(time.time() - issued["issued_at"], 2) if "issued_at" in issued else None,
        )

        # 理解していない場合、前提知識の探索をバックグラウンドで開始し、
        # 生成の完了を待たずに即座にレスポンスを返す
        if not data.understands:
            task = asyncio.create_task(
                generate_prerequisites_in_background(data.session_id, data.concept)
            )
            session.setdefault("pending_tasks", []).append(task)

        return {"message": "回答を記録しました"}

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"回答記録エラー: {str(e)}")

@app.post("/generate-prerequisite-text")
async def generate_prerequisite_text(data: SessionData):
    """前提知識文を生成"""
    try:
        session = sessions.get(data.session_id)
        if not session:
            raise HTTPException(status_code=404, detail=SESSION_EXPIRED_MESSAGE)

        prerequisite_text = await _prerequisite_job(data.session_id, session).wait()
        return {"prerequisite_text": prerequisite_text}

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"前提文生成エラー: {str(e)}")


@app.post("/generate-prerequisite-text-stream")
async def generate_prerequisite_text_stream(data: SessionData):
    """前提知識文を、生成した分から少しずつ返す（1行1つの JSON）"""
    session = sessions.get(data.session_id)
    if not session:
        raise HTTPException(status_code=404, detail=SESSION_EXPIRED_MESSAGE)
    return StreamingResponse(_prerequisite_job(data.session_id, session).ndjson(),
                             media_type="application/x-ndjson")


def _stream_job_once(session: dict, key: str, make_coro) -> StreamJob:
    """同じセッションで同じ生成を1回だけ行う。開き直したときは同じ生成につなぎ直す。失敗していればやり直す"""
    job = session.get(key)
    if job is None or (job.done and job.error):
        job = StreamJob().start(make_coro)
        session[key] = job
    return job


def _prerequisite_job(session_id: str, session: dict) -> StreamJob:
    return _stream_job_once(session, "prerequisite_job",
                            lambda job: _generate_prerequisite(session_id, session, job.append))


async def _generate_prerequisite(session_id: str, session: dict, on_delta=None) -> str:
    """前提知識文を生成し、記録してセッションに保存する（1つのセッションで1回だけ呼ばれる）"""
    generator = PrerequisiteGenerator()
    started = time.time()
    prerequisite_text = await generator.generate_text(
        session["knowledge_graph"],
        session["user_knowledge"],
        session["pdf_content"],
        on_delta,
    )

    # 実験記録：前提知識文の生成
    recorder.record(
        "prerequisite_text", session_id, session, "proposed",
        unknown_concepts=[k["concept"] for k in session["user_knowledge"] if not k["understands"]],
        input_chars=len(session["pdf_content"]),
        output_chars=len(prerequisite_text),
        generation_seconds=round(time.time() - started, 2),
        text=prerequisite_text,
    )

    # 知識グラフを最終的なログファイルとして保存
    log_filepath = kg_logger.save_knowledge_graph(
        session_id,
        session["knowledge_graph"],
        session["user_knowledge"],
        metadata={
            "prerequisite_text_generated": True,
            "text_length": len(prerequisite_text)
        }
    )
    print(f"Knowledge graph saved to: {log_filepath}")

    # セッションに前提知識文を保存（チャットボットで使用）
    session["prerequisite_text"] = prerequisite_text
    session["chat_history"] = []
    return prerequisite_text


def _comparison_job(session_id: str, session: dict, task: str) -> StreamJob:
    if task not in ("simplify", "summarize"):
        raise HTTPException(status_code=400, detail=f"未対応の処理です: {task}")

    async def generate(job: StreamJob) -> str:
        generator = ComparisonGenerator()
        started = time.time()
        text = await generator.generate_text(task, session["pdf_content"], job.append)

        # 実験記録：平易化・要約の生成
        recorder.record(
            "comparison_text", session_id, session, task,
            input_chars=len(session["pdf_content"]),
            output_chars=len(text),
            generation_seconds=round(time.time() - started, 2),
            text=text,
        )
        return text

    # 実験で画面を開き直したときに作り直さない
    return _stream_job_once(session, f"comparison_job_{task}", generate)


@app.post("/generate-comparison-text")
async def generate_comparison_text(data: ComparisonData):
    """比較手法（平易化・要約）の文章を生成"""
    try:
        session = sessions.get(data.session_id)
        if not session:
            raise HTTPException(status_code=404, detail=SESSION_EXPIRED_MESSAGE)
        text = await _comparison_job(data.session_id, session, data.task).wait()
        return {"text": text}

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"生成エラー: {str(e)}")


@app.post("/generate-comparison-text-stream")
async def generate_comparison_text_stream(data: ComparisonData):
    """平易化・要約の文章を、生成した分から少しずつ返す（1行1つの JSON）"""
    session = sessions.get(data.session_id)
    if not session:
        raise HTTPException(status_code=404, detail=SESSION_EXPIRED_MESSAGE)
    return StreamingResponse(_comparison_job(data.session_id, session, data.task).ndjson(),
                             media_type="application/x-ndjson")

CHAT_MAX_HISTORY = 20  # 直近10往復分
# GPT自由使用条件のモデル（ほかの処理と共通。llm_config.py で決める）
GPT_FREE_USE_MODEL = LLM_MODEL
# 他のモジュールと同じく、安全のため30万文字（約60kトークン）を上限とする
CHAT_PAPER_MAX_CHARS = 300000

def _chat_job(session_id: str, session: dict, message: str) -> StreamJob:
    """提案システムの質問応答の1往復。生成は裏で最後まで行い、記録と履歴の保存もそこで行う"""
    prerequisite_text = session.get("prerequisite_text", "")
    if not prerequisite_text:
        raise HTTPException(status_code=400, detail="前提知識文がまだ生成されていません")

    # 知識グラフから理解していない概念を取得
    unknown_concepts = [
        entry["concept"] for entry in session.get("user_knowledge", [])
        if not entry["understands"]
    ]

    system_prompt = (
        "あなたは情報科学論文の読解を支援するアシスタントです。\n"
        "以下の前提知識文と論文本文を参考にして、ユーザーの質問にわかりやすく回答してください。\n"
        "回答は簡潔にしつつ、必要に応じて具体例を交えて説明してください。\n"
        "前提知識文や論文の範囲を大きく超える質問には、範囲外であることを伝えてください。\n\n"
        f"【前提知識文】\n{prerequisite_text}\n\n"
        f"【ユーザーが理解していない概念】\n{', '.join(unknown_concepts) if unknown_concepts else 'なし'}\n\n"
        f"【論文本文（参考）】\n{session['pdf_content'][:CHAT_PAPER_MAX_CHARS]}"
    )

    # 会話履歴を構築
    messages = [{"role": "system", "content": system_prompt}]
    for entry in session.get("chat_history", [])[-CHAT_MAX_HISTORY:]:
        messages.append(entry)
    messages.append({"role": "user", "content": message})

    async def generate(job: StreamJob) -> str:
        client = AsyncOpenAI(api_key=os.getenv("OPENAI_API_KEY"))
        started = time.time()
        reply = (await complete(client, LLM_MODEL, messages, job.append)).strip()

        # 実験記録：質問応答の1往復
        recorder.record(
            "chat", session_id, session, "proposed",
            question=message,
            answer=reply,
            response_seconds=round(time.time() - started, 2),
        )

        # 会話履歴を保存
        session["chat_history"].append({"role": "user", "content": message})
        session["chat_history"].append({"role": "assistant", "content": reply})

        # 履歴が上限を超えたら古いものを削除
        if len(session["chat_history"]) > CHAT_MAX_HISTORY:
            session["chat_history"] = session["chat_history"][-CHAT_MAX_HISTORY:]
        return reply

    return StreamJob().start(generate)


def _gpt_chat_job(session_id: str, session: dict, message: str) -> StreamJob:
    """GPT自由使用条件の1往復（添付した論文全文を渡し、役割や答え方は指示しない）"""
    history = session.setdefault("gpt_history", [])
    system_prompt = (
        "以下は、ユーザーが添付した論文です。\n\n"
        f"【論文全文】\n{session['pdf_content'][:CHAT_PAPER_MAX_CHARS]}"
    )
    # 履歴はすべて送り、出力の上限と温度パラメータは指定しない
    messages = [{"role": "system", "content": system_prompt}, *history,
                {"role": "user", "content": message}]

    async def generate(job: StreamJob) -> str:
        client = AsyncOpenAI(api_key=os.getenv("OPENAI_API_KEY"))
        started = time.time()
        reply = (await complete(client, GPT_FREE_USE_MODEL, messages, job.append)).strip()

        history.append({"role": "user", "content": message})
        history.append({"role": "assistant", "content": reply})

        # 実験記録：GPT自由使用の1往復
        recorder.record(
            "chat", session_id, session, "gpt",
            question=message,
            answer=reply,
            response_seconds=round(time.time() - started, 2),
        )
        return reply

    return StreamJob().start(generate)


def _session_or_404(session_id: str) -> dict:
    session = sessions.get(session_id)
    if not session:
        raise HTTPException(status_code=404, detail=SESSION_EXPIRED_MESSAGE)
    return session


@app.post("/chat")
async def chat(data: ChatData):
    """前提知識文に関するチャット対話"""
    try:
        session = _session_or_404(data.session_id)
        reply = await _chat_job(data.session_id, session, data.message).wait()
        return {"reply": reply}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"チャットエラー: {str(e)}")


@app.post("/chat-stream")
async def chat_stream(data: ChatData):
    """前提知識文に関するチャットの回答を、生成した分から少しずつ返す（1行1つの JSON）"""
    session = _session_or_404(data.session_id)
    return StreamingResponse(_chat_job(data.session_id, session, data.message).ndjson(),
                             media_type="application/x-ndjson")


@app.post("/gpt-chat")
async def gpt_chat(data: ChatData):
    """GPT自由使用条件の対話（添付した論文全文を渡し、役割や答え方は指示しない）"""
    try:
        session = _session_or_404(data.session_id)
        reply = await _gpt_chat_job(data.session_id, session, data.message).wait()
        return {"reply": reply}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"チャットエラー: {str(e)}")


@app.post("/gpt-chat-stream")
async def gpt_chat_stream(data: ChatData):
    """GPT自由使用条件の回答を、生成した分から少しずつ返す（1行1つの JSON）"""
    session = _session_or_404(data.session_id)
    return StreamingResponse(_gpt_chat_job(data.session_id, session, data.message).ndjson(),
                             media_type="application/x-ndjson")


# ---------------------------------------------------------------------------
# 評価実験（/experiment のページ）。割り当てと進み具合は services/experiment_plan.py
# ---------------------------------------------------------------------------

# 出来事の記号 → 時刻のシートに書く名前
EXPERIMENT_EVENTS = {
    "knowledge_check_done": "知識確認の終了",
    "prerequisite_shown": "前提知識文の生成完了",
    "paper_opened": "論文を開いた",  # 「論文を開く」を押すたびに記録する（段階は進めない）
    "hidden": "画面を離れた",
    "visible": "画面に戻った",
    "reading_done": "読み終えた",
    "test_done": "テスト完了",
}


class StartRoundData(BaseModel):
    pid: str
    round: int


class ConsentData(BaseModel):
    pid: str
    agree: bool
    checked_items: List[int] = []  # 印を付けた確認項目の番号（1から）


class QuestionnaireData(BaseModel):
    pid: str
    answers: Dict[str, str]


class TestSubmitData(BaseModel):
    pid: str
    round: int
    answers: Dict[str, str]  # 問題番号 → "A"〜"D" または "unknown"（分からない）


class ExperimentEventData(BaseModel):
    pid: str
    round: int
    event: str
    detail: str = ""


async def _experiment_participant(pid: str):
    """協力者ID から順番と進み具合を返す。登録されていなければ 404"""
    pid = pid.strip()
    order_no = await experiment_state.get_order(pid)
    if order_no is None:
        raise HTTPException(status_code=404, detail="この協力者IDは登録されていません。実験者に連絡してください。")
    progress = await experiment_state.get_progress(pid)
    return pid, order_no, progress


def _active_round(progress: dict, round_no: int):
    """今進めている回の情報。セッションが切れていたら None"""
    active = progress.get("active")
    if not active or active["round"] != round_no or active["session_id"] not in sessions:
        return None
    return active


@app.get("/experiment/status")
async def experiment_status(pid: str):
    """協力者の5回分の割り当てと、何回目まで終えたか、今の回の段階を返す。
    実験者が「中止」とした ID は 403（枠を次の人に渡しているので、続けさせない）"""
    pid, order_no, progress = await _experiment_participant(pid)
    if await experiment_state.is_withdrawn(pid):
        raise HTTPException(status_code=403, detail=experiment_plan.withdrawn_message())
    rounds = []
    for n, (condition, paper_index) in enumerate(experiment_plan.sequence(order_no), start=1):
        rounds.append({"round": n, "condition": condition,
                       "paper_title": experiment_plan.PAPERS[paper_index]["title"]})
    active = _active_round(progress, progress["completed"] + 1)
    return {
        "order_no": order_no,
        "rounds": rounds,
        "completed": progress["completed"],
        "consented": progress.get("consented"),
        "questionnaire_done": progress.get("questionnaire_done", False),
        "active": {"round": active["round"], "stage": active["stage"], "session_id": active["session_id"],
                   "paper_opened": bool(active.get("paper_opened"))}
        if active else None,
    }


@app.post("/experiment/start-round")
async def experiment_start_round(data: StartRoundData):
    """回を始める。読解時間はここで記録する「開始」から数える（論文の読み込みと生成の待ちを含む）"""
    pid, order_no, progress = await _experiment_participant(data.pid)
    if await experiment_state.is_withdrawn(pid):
        raise HTTPException(status_code=403, detail=experiment_plan.withdrawn_message())
    if progress.get("consented") is not True or not progress.get("questionnaire_done"):
        raise HTTPException(status_code=400, detail="同意と事前アンケートを先に済ませてください。")
    if data.round != progress["completed"] + 1 or data.round > experiment_plan.ROUNDS:
        raise HTTPException(status_code=400, detail="この回はまだ始められないか、すでに終わっています。")

    # 画面を開き直したときは、同じ回を続ける
    active = _active_round(progress, data.round)
    if active:
        return {"session_id": active["session_id"], "stage": active["stage"],
                "paper_opened": bool(active.get("paper_opened"))}

    condition, paper_index = experiment_plan.sequence(order_no)[data.round - 1]
    experiment_plan.record_event(pid, order_no, data.round, condition, paper_index, "開始")
    try:
        content = experiment_plan.paper_path(paper_index).read_bytes()
        result = DocumentProcessor().extract_pdf_bytes(content)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"論文の読み込みに失敗しました: {str(e)}")

    session_id = create_session(
        result["text"], pid, experiment_plan.PAPERS[paper_index]["file"],
        round=data.round, order_no=order_no, condition=condition)
    # 提案手法は知識確認から始め、前提知識文が出るまで論文を見せない
    stage = "assessment" if condition == "proposed" else "reading"
    progress["active"] = {"round": data.round, "session_id": session_id, "stage": stage,
                          "condition": condition, "paper_index": paper_index, "paper_opened": False}
    return {"session_id": session_id, "stage": stage, "paper_opened": False}


@app.post("/experiment/event")
async def experiment_event(data: ExperimentEventData):
    """回の中の出来事を記録し、段階を進める"""
    pid, order_no, progress = await _experiment_participant(data.pid)
    if data.event not in EXPERIMENT_EVENTS:
        raise HTTPException(status_code=400, detail=f"未対応の出来事です: {data.event}")
    active = progress.get("active")
    if not active or active["round"] != data.round:
        raise HTTPException(status_code=400, detail="この回は進行中ではありません。")

    # 段階を進める出来事は、決まった段階からだけ受け付ける（開き直したときの二重の記録を防ぐ）
    required = {"knowledge_check_done": "assessment", "prerequisite_shown": "generating",
                "reading_done": "reading", "test_done": "test"}.get(data.event)
    if required and active["stage"] != required:
        return {"stage": active["stage"]}
    # 論文を一度も配っていない回は、読み終えたことにしない（12-22。論文を開かずにテストへ進めないように）
    if data.event == "reading_done" and not active.get("paper_opened"):
        raise HTTPException(status_code=409, detail="論文を開いてから「読み終えた」を押してください。")

    experiment_plan.record_event(pid, order_no, data.round, active["condition"], active["paper_index"],
                                 EXPERIMENT_EVENTS[data.event], data.detail, active["session_id"])
    if data.event == "knowledge_check_done":
        active["stage"] = "generating"
    elif data.event == "prerequisite_shown":
        active["stage"] = "reading"
    elif data.event == "reading_done":
        # これ以降、この回の論文は配信しない
        active["stage"] = "test"
    elif data.event == "test_done":
        _finish_round(progress, data.round)
    return {"stage": progress["active"]["stage"] if progress.get("active") else "done"}


def _finish_round(progress: dict, round_no: int) -> None:
    progress["completed"] = round_no
    progress["active"] = None


@app.get("/experiment/paper")
async def experiment_paper(pid: str, round: int):
    """読解中の回の論文 PDF を返す。読み終えた後や、提案手法の知識確認中は返さない"""
    pid, order_no, progress = await _experiment_participant(pid)
    active = _active_round(progress, round)
    if not active or active["stage"] != "reading":
        raise HTTPException(status_code=403, detail="今は論文を表示できません。")
    path = experiment_plan.paper_path(active["paper_index"])
    # この回の論文を配った（「読み終えた」を受け付ける条件）
    active["paper_opened"] = True
    return FileResponse(path, media_type="application/pdf",
                        headers={"Content-Disposition": "inline", "Cache-Control": "no-store"})


@app.get("/experiment/consent-pdf")
async def experiment_consent_pdf(pid: str):
    """同意書（実験の説明）の PDF"""
    await _experiment_participant(pid)
    if not experiment_plan.CONSENT_PDF.exists():
        raise HTTPException(status_code=404, detail="同意書がまだ用意されていません。実験者に連絡してください。")
    return FileResponse(experiment_plan.CONSENT_PDF, media_type="application/pdf",
                        headers={"Content-Disposition": "inline"})


@app.get("/experiment/consent-items")
async def experiment_consent_items(pid: str = ""):
    """同意の画面の確認項目。共通の URL から来た人（まだ ID がない）は pid なしで読む"""
    if pid.strip():
        await _experiment_participant(pid)
    return experiment_plan.load_consent()


@app.post("/experiment/consent")
async def experiment_consent(data: ConsentData):
    """同意する／同意しないを記録する。同意しなかった場合はそこで終わる"""
    pid, order_no, progress = await _experiment_participant(data.pid)
    if progress.get("consented") is None:
        if data.agree:
            # 同意するのは、すべての確認項目に印を付けたときだけ
            total = experiment_plan.consent_check_count()
            if sorted(set(data.checked_items)) != list(range(1, total + 1)):
                raise HTTPException(status_code=400, detail="すべての項目に印を付けてください。")
        recorder.record("consent", "", {"participant_id": pid}, "", agree=data.agree,
                        checked_items=sorted(set(data.checked_items)))
        progress["consented"] = data.agree
    return {"consented": progress["consented"]}


class RegisterData(BaseModel):
    checked_items: List[int] = []  # 印を付けた確認項目の番号（1から）
    test: bool = False  # 動作確認用（T で始まる ID を、テスト用のシートに割り振る）


@app.get("/experiment/recruitment")
async def experiment_recruitment(test: bool = False):
    """共通の URL から来た人を、まだ受け付けているか。締め切っていたら、出す文面も返す"""
    is_open = await experiment_state.recruitment_open(test)
    return {"open": is_open, "message": "" if is_open else experiment_plan.CLOSED_MESSAGE}


@app.post("/experiment/register")
async def experiment_register(data: RegisterData):
    """共通の URL から来た人が同意したときに、協力者ID と順番を割り振り、同意を記録する。
    同意しなかった人や参加の条件に当てはまらなかった人は、ここを呼ばない（ID を割り振らず、何も記録しない）"""
    total = experiment_plan.consent_check_count()
    checked = sorted(set(data.checked_items))
    if checked != list(range(1, total + 1)):
        raise HTTPException(status_code=400, detail="すべての項目に印を付けてください。")
    assigned = await experiment_state.assign_new_participant(data.test)
    if assigned is None:
        # 締め切った後に同意を押した人。ID を振らず、何も記録しない
        raise HTTPException(status_code=409, detail=experiment_plan.CLOSED_MESSAGE)
    pid, order_no = assigned
    recorder.record("consent", "", {"participant_id": pid}, "", agree=True, checked_items=checked)
    experiment_state.participants[pid]["consented"] = True
    return {"pid": pid, "consented": True}


@app.get("/experiment/payment-form")
async def experiment_payment_form(pid: str):
    """謝金の手続きのフォームの URL。5回すべてを終えた人にだけ返す（途中でやめた人には謝金を払わない）"""
    pid, order_no, progress = await _experiment_participant(pid)
    if progress["completed"] < experiment_plan.ROUNDS:
        raise HTTPException(status_code=403, detail="実験を最後まで終えた方だけが開けます。")
    return {"url": experiment_plan.load_payment_form_url()}


@app.get("/experiment/questionnaire")
async def experiment_questionnaire(pid: str):
    await _experiment_participant(pid)
    return {"items": experiment_plan.load_questionnaire()}


@app.post("/experiment/questionnaire")
async def experiment_questionnaire_submit(data: QuestionnaireData):
    """事前アンケートの回答を、1項目1行で記録する"""
    pid, order_no, progress = await _experiment_participant(data.pid)
    if progress.get("consented") is not True:
        raise HTTPException(status_code=400, detail="同意を先に済ませてください。")
    if progress.get("questionnaire_done"):
        return {"done": True}
    items = experiment_plan.load_questionnaire()
    for item in items:
        answer = (data.answers.get(item["id"]) or "").strip()
        if item.get("required") and not answer:
            raise HTTPException(status_code=400, detail=f"未回答の項目があります：{item['label']}")
        if item["type"] == "choice" and answer and answer not in item["options"]:
            raise HTTPException(status_code=400, detail=f"選択肢にない回答です：{item['label']}")
    for item in items:
        recorder.record("questionnaire", "", {"participant_id": pid}, "",
                        item_id=item["id"], item=item["label"], answer=(data.answers.get(item["id"]) or "").strip())
    progress["questionnaire_done"] = True
    return {"done": True}


@app.get("/experiment/test")
async def experiment_test(pid: str, round: int):
    """理解度確認テストの問題を返す（正答と問題の種類は返さない）。テストの段階でだけ返す"""
    pid, order_no, progress = await _experiment_participant(pid)
    active = progress.get("active")
    if not active or active["round"] != round or active["stage"] != "test":
        raise HTTPException(status_code=403, detail="今はテストを表示できません。")
    test = experiment_plan.load_test(active["paper_index"])
    if test is None:
        # 問題をまだ作っていない論文（開発中）。画面は仮の「テストを終えた」を出す
        return {"available": False, "questions": []}
    if not active.get("test_shown"):
        active["test_shown"] = True
        experiment_plan.record_event(pid, order_no, round, active["condition"], active["paper_index"],
                                     "テストの表示", "", active["session_id"])
    return {"available": True, "questions": [
        {"number": q["number"], "text": q["text"], "choices": q["choices"]} for q in test["questions"]]}


@app.post("/experiment/test-submit")
async def experiment_test_submit(data: TestSubmitData):
    """理解度確認テストの回答を採点して1問1行で記録し、その回を終える"""
    pid, order_no, progress = await _experiment_participant(data.pid)
    active = progress.get("active")
    if not active or active["round"] != data.round or active["stage"] != "test":
        # 送信が二重に届いた場合など。すでに終わっていればそのまま返す
        if progress["completed"] >= data.round:
            return {"stage": "done"}
        raise HTTPException(status_code=400, detail="この回のテストは受け付けられません。")
    test = experiment_plan.load_test(active["paper_index"])
    if test is None:
        raise HTTPException(status_code=400, detail="この論文のテストはまだ用意されていません。")
    valid = set(experiment_plan.CHOICE_LABELS) | {experiment_plan.UNKNOWN_CHOICE}
    for q in test["questions"]:
        if data.answers.get(str(q["number"])) not in valid:
            raise HTTPException(status_code=400, detail="すべての問題に答えてください。")

    session = {"participant_id": pid, "round": data.round,
               "paper_filename": experiment_plan.PAPERS[active["paper_index"]]["file"]}
    for q in test["questions"]:
        choice = data.answers[str(q["number"])]
        recorder.record(
            "test_answer", active["session_id"], session, active["condition"],
            question_number=q["number"],
            question_type=experiment_plan.QUESTION_TYPE_LABELS.get(q["type"], q["type"]),
            choice="分からない" if choice == experiment_plan.UNKNOWN_CHOICE else choice,
            correct_answer=q["answer"],
            correct=(choice == q["answer"]),
        )
    experiment_plan.record_event(pid, order_no, data.round, active["condition"], active["paper_index"],
                                 "テスト完了", "", active["session_id"])
    _finish_round(progress, data.round)
    return {"stage": "done"}


def _resume_prerequisites(session_id: str, concept: str) -> None:
    session = sessions[session_id]
    task = asyncio.create_task(generate_prerequisites_in_background(session_id, concept))
    session.setdefault("pending_tasks", []).append(task)


@app.on_event("startup")
async def _restore_state():
    """サーバーが再起動したときに、保存した読解中の状態を読み戻し、定期的な保存を始める"""
    if not state_store.STATE_DIR:
        return
    try:
        state_store.load(sessions, experiment_state, _resume_prerequisites)
    except Exception as e:
        print(f"状態の読み戻しに失敗しました: {e}", flush=True)
    app.state.save_task = asyncio.create_task(state_store.save_loop(sessions, experiment_state))


@app.on_event("shutdown")
async def _save_state():
    """止まる直前に、状態を保存し、まだシートに書いていない記録を書く"""
    try:
        if state_store.save(sessions, experiment_state):
            print("状態を保存しました", flush=True)
    except Exception as e:
        print(f"状態の保存に失敗しました: {e}", flush=True)
    try:
        await asyncio.wait_for(recorder.flush_now(), timeout=8)
    except Exception as e:
        print(f"記録の書き込みに失敗しました: {e}", flush=True)


if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("PORT", 8000))
    # 止めるときに、つながったままの接続を待ち続けない（状態の保存を先に行うため）
    uvicorn.run(app, host="0.0.0.0", port=port, timeout_graceful_shutdown=5)
