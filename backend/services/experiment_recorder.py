"""実験記録を Cloud Logging（標準出力）と Google スプレッドシートに残す。

- 標準出力には必ず1行の JSON を出す（スプレッドシートへの書き込みに失敗したときの控え）
- スプレッドシートには、記録の種類ごとのシートに1件1行で追記する。書き込みは裏で行い、実験協力者を待たせない
- Sheets API には回数の上限がある（超えると 429）。そのため、記録は数秒ためてシートごとに1回でまとめて書き、
  上限に当たったときや一時的な失敗のときは、間を空けて再試行する（12-16 本人。3人同時で上限に当たり、行が抜けたため）
- 認証は Cloud Run のサービスアカウントを使う（メタデータサーバーからトークンを得る）。
  スプレッドシートは本人が持ち、サービスアカウントを編集者として共有しておく。
  環境変数 RECORD_SPREADSHEET_ID がないとき（手元での開発など）は、標準出力だけにする
"""
import asyncio
import json
import os
import time
from datetime import datetime, timezone, timedelta
from urllib.parse import quote

import httpx

JST = timezone(timedelta(hours=9))
SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets"
METADATA_TOKEN_URL = (
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"
    "?scopes=https://www.googleapis.com/auth/spreadsheets"
)
CELL_LIMIT = 50000  # スプレッドシートの1セルの上限
FLUSH_DELAY = 2.0  # 記録をためてからまとめて書くまでの秒数
# 再試行の待ち時間（秒）。上限は1分あたりの回数なので、最後は1分以上空ける。合計で約3分半
RETRY_DELAYS = [2, 4, 8, 15, 30, 60, 90]
RETRY_STATUS = {429, 500, 502, 503, 504}
UNSET = "未設定"
# T で始まる協力者ID（予備実験・動作確認）の記録は、名前にこれを付けたシートに分けて書く
TEST_SHEET_SUFFIX = "（テスト）"


def is_test_participant(participant_id: str) -> bool:
    return (participant_id or "").startswith("T")


def sheet_name(base: str, participant_id: str) -> str:
    """記録先のシート名。テスト用の ID なら「（テスト）」を付ける"""
    return base + TEST_SHEET_SUFFIX if is_test_participant(participant_id) else base

CONDITION_LABELS = {
    "proposed": "提案手法",
    "gpt": "GPT自由使用",
    "simplify": "平易化",
    "summarize": "要約",
    "original": "元論文",
}

COMMON_COLUMNS = [("timestamp", "時刻"), ("participant_id", "協力者ID"), ("round", "回目"), ("condition", "条件"),
                  ("session_id", "セッションID"), ("paper_filename", "論文ファイル名")]

# 記録の種類ごとのシート名と列（キー, 見出し）
SHEETS = {
    "knowledge_check": ("知識確認", [
        ("question_number", "何問目"), ("concept", "概念"), ("description", "説明文"),
        ("understands", "回答"), ("depth", "深さ"), ("is_main_concept", "主要概念"),
        ("parent_concepts", "元の概念"),
        ("response_seconds", "回答秒数"),
    ]),
    "prerequisite_text": ("前提知識文", [
        ("unknown_concepts", "未知概念"), ("input_chars", "入力字数"), ("output_chars", "出力字数"),
        ("generation_seconds", "生成秒数"), ("text", "文章"),
    ]),
    "chat": ("質問応答", [
        ("question", "質問"), ("answer", "回答"), ("response_seconds", "回答秒数"),
    ]),
    "comparison_text": ("平易化・要約", [
        ("input_chars", "入力字数"), ("output_chars", "出力字数"),
        ("generation_seconds", "生成秒数"), ("text", "文章"),
    ]),
    # 未知概念検出で、やり直しても失敗した処理（前提概念の生成、基礎概念の判定）。動きは変えず、起きた回と概念を残す
    "llm_failure": ("処理の失敗", [
        ("process", "処理"), ("concept", "概念"), ("error", "エラー"),
    ]),
    # 実験の流れの時刻（開始、読み終えた、画面を離れた・戻った、テスト完了など）。読解時間はここから求める
    "timeline": ("時刻", [
        ("order_no", "順番"), ("what", "出来事"), ("detail", "詳細"),
    ]),
    # 同意の画面の回答（同意する／同意しない）
    "consent": ("同意", [("agree", "同意"), ("checked_items", "印を付けた項目")]),
    # 事前アンケート（1項目1行）
    "questionnaire": ("アンケート", [("item_id", "項目ID"), ("item", "項目"), ("answer", "回答")]),
    # 理解度確認テスト（1問1行）
    "test_answer": ("テスト回答", [
        ("question_number", "問題番号"), ("question_type", "種類"), ("choice", "選んだ選択肢"),
        ("correct_answer", "正答"), ("correct", "正誤"),
    ]),
}


def _cell(key, value):
    if value is None:
        return ""
    if key == "understands":
        return "分かる" if value else "分からない"
    if key == "is_main_concept":
        return "はい" if value else "いいえ"
    if key == "correct":
        return "正解" if value else "不正解"
    if key == "agree":
        return "同意する" if value else "同意しない"
    if isinstance(value, list):
        return "、".join(str(v) for v in value)
    if isinstance(value, str) and len(value) > CELL_LIMIT:
        note = "（以下省略。全文は Cloud Logging の記録にある）"
        return value[:CELL_LIMIT - len(note)] + note
    return value


class ExperimentRecorder:
    def __init__(self):
        self.spreadsheet_id = os.getenv("RECORD_SPREADSHEET_ID", "")
        self._token = ""
        self._token_expires_at = 0.0
        self._ready_sheets: set = set()
        self._lock = asyncio.Lock()
        # シートへの書き込みは1つずつ順に行い、行の順番を時刻順に保つ
        self._write_lock = asyncio.Lock()
        # まだシートに書いていない記録（記録した順）。裏の書き込み役が数秒ごとにまとめて書く
        self._pending: list = []
        self._flusher = None

    def record(self, event: str, session_id: str, session: dict, condition: str, **data) -> None:
        """記録を1件残す。標準出力にはすぐ出し、スプレッドシートへは裏でまとめて書く"""
        entry = {
            "event": event,
            "timestamp": datetime.now(JST).isoformat(timespec="milliseconds"),
            "participant_id": session.get("participant_id") or UNSET,
            "round": session.get("round", ""),
            "condition": CONDITION_LABELS.get(condition, condition),
            "session_id": session_id,
            "paper_filename": session.get("paper_filename", ""),
            **data,
        }
        print(json.dumps({"experiment_record": entry}, ensure_ascii=False), flush=True)

        if not self.spreadsheet_id or event not in SHEETS:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._pending.append((event, entry))
        if self._flusher is None or self._flusher.done():
            self._flusher = loop.create_task(self._flush_loop())

    async def _flush_loop(self) -> None:
        """たまった記録を、シートごとにまとめて書く。書いている間に増えた分は次の回で書く"""
        while self._pending:
            await asyncio.sleep(FLUSH_DELAY)
            batch, self._pending = self._pending, []
            by_sheet: dict = {}  # シート名 → (見出し, 行の一覧, 記録の一覧)。記録した順を保つ
            for event, entry in batch:
                base, columns = SHEETS[event]
                columns = COMMON_COLUMNS + columns
                sheet = sheet_name(base, entry.get("participant_id", ""))
                titles, rows, entries = by_sheet.setdefault(sheet, ([t for _, t in columns], [], []))
                rows.append([_cell(key, entry.get(key)) for key, _ in columns])
                entries.append((event, entry))
            for sheet, (titles, rows, entries) in by_sheet.items():
                try:
                    async with self._write_lock:
                        async with httpx.AsyncClient(timeout=30) as client:
                            await self._ensure_sheet(client, sheet, titles)
                            url = (f"{SHEETS_API}/{self.spreadsheet_id}/values/{quote(sheet)}!A1:append"
                                   "?valueInputOption=RAW&insertDataOption=INSERT_ROWS")
                            res = await self._request(client, "POST", url, json={"values": rows})
                            res.raise_for_status()
                except Exception as e:
                    # 記録の失敗で実験を止めない。標準出力の控えから取り戻せる
                    for event, entry in entries:
                        print(json.dumps({"experiment_record_sheet_error": {
                            "event": event, "session_id": entry.get("session_id"),
                            "participant_id": entry.get("participant_id"),
                            "timestamp": entry.get("timestamp"), "error": str(e)}}, ensure_ascii=False), flush=True)

    async def flush_now(self) -> None:
        """止まる直前に、たまった記録をすぐ書く"""
        if self._flusher is not None and not self._flusher.done():
            await self._flusher
        if self._pending:
            await self._flush_loop()

    async def _request(self, client: httpx.AsyncClient, method: str, url: str, **kwargs) -> httpx.Response:
        """Sheets API を呼ぶ。上限（429）・一時的なエラー・通信の失敗のときは、間を空けて再試行する。
        400（シートがないなど）はそのまま返す"""
        for attempt, delay in enumerate(RETRY_DELAYS + [None]):
            try:
                headers = {"Authorization": f"Bearer {await self._get_token(client)}"}
                res = await client.request(method, url, headers=headers, **kwargs)
                if res.status_code not in RETRY_STATUS:
                    if res.status_code != 400:
                        res.raise_for_status()
                    return res
                error = f"HTTP {res.status_code}"
            except httpx.TransportError as e:
                error = f"{type(e).__name__}: {e}"
            if delay is None:
                raise RuntimeError(f"再試行しても失敗しました（{attempt + 1}回）：{error}")
            print(json.dumps({"experiment_record_sheet_retry": {
                "attempt": attempt + 1, "wait_seconds": delay, "error": error}}, ensure_ascii=False), flush=True)
            await asyncio.sleep(delay)

    async def read_sheet(self, sheet: str) -> list:
        """シートの全行（見出しを含む）を返す。スプレッドシートがない・シートがないときは空のリスト"""
        if not self.spreadsheet_id:
            return []
        async with httpx.AsyncClient(timeout=30) as client:
            res = await self._request(client, "GET", f"{SHEETS_API}/{self.spreadsheet_id}/values/{quote(sheet)}")
            if res.status_code == 400:  # シートがない
                return []
            return res.json().get("values", [])

    async def create_sheet_with_rows(self, sheet: str, rows: list) -> None:
        """シートを作って行を書き込む（すでにあれば何もしない）。割り当てのシートの初期値に使う"""
        if not self.spreadsheet_id:
            return
        async with self._write_lock:
            async with httpx.AsyncClient(timeout=30) as client:
                if await self._sheet_exists(client, sheet):
                    return
                await self._add_sheet(client, sheet, rows)

    async def append_rows_now(self, sheet: str, header: list, rows: list) -> None:
        """行をすぐに（ためずに）追記する。シートがなければ見出しを付けて作る。
        見出しの列が header より少なければ、足りない見出しを1行目の右に足す（既存の値は書き換えない）。
        割り当てのシートに、同意した人の ID を書くのに使う（書けたことを確かめてから ID を返すため）"""
        if not self.spreadsheet_id:
            return
        async with self._write_lock:
            async with httpx.AsyncClient(timeout=30) as client:
                if not await self._sheet_exists(client, sheet):
                    await self._add_sheet(client, sheet, [header])
                else:
                    res = await self._request(client, "GET",
                                              f"{SHEETS_API}/{self.spreadsheet_id}/values/{quote(sheet)}!1:1")
                    res.raise_for_status()
                    first = (res.json().get("values") or [[]])[0]
                    if len(first) < len(header):
                        res = await self._request(
                            client, "PUT",
                            f"{SHEETS_API}/{self.spreadsheet_id}/values/{quote(sheet)}!A1?valueInputOption=RAW",
                            json={"values": [first + header[len(first):]]})
                        res.raise_for_status()
                url = (f"{SHEETS_API}/{self.spreadsheet_id}/values/{quote(sheet)}!A1:append"
                       "?valueInputOption=RAW&insertDataOption=INSERT_ROWS")
                res = await self._request(client, "POST", url, json={"values": rows})
                res.raise_for_status()

    async def _get_token(self, client: httpx.AsyncClient) -> str:
        async with self._lock:
            if self._token and time.time() < self._token_expires_at - 60:
                return self._token
            res = await client.get(METADATA_TOKEN_URL, headers={"Metadata-Flavor": "Google"})
            res.raise_for_status()
            payload = res.json()
            self._token = payload["access_token"]
            self._token_expires_at = time.time() + int(payload.get("expires_in", 3600))
            return self._token

    async def _sheet_exists(self, client: httpx.AsyncClient, sheet: str) -> bool:
        res = await self._request(client, "GET", f"{SHEETS_API}/{self.spreadsheet_id}",
                                  params={"fields": "sheets.properties.title"})
        res.raise_for_status()
        return sheet in {s["properties"]["title"] for s in res.json().get("sheets", [])}

    async def _add_sheet(self, client: httpx.AsyncClient, sheet: str, rows: list) -> None:
        """シートを足し、1行目から rows を書く"""
        res = await self._request(client, "POST", f"{SHEETS_API}/{self.spreadsheet_id}:batchUpdate",
                                  json={"requests": [{"addSheet": {"properties": {
                                      "title": sheet, "gridProperties": {"frozenRowCount": 1}}}}]})
        res.raise_for_status()
        res = await self._request(
            client, "PUT", f"{SHEETS_API}/{self.spreadsheet_id}/values/{quote(sheet)}!A1?valueInputOption=RAW",
            json={"values": rows})
        res.raise_for_status()

    async def _ensure_sheet(self, client: httpx.AsyncClient, sheet: str, titles: list) -> None:
        """シートがなければ作り、1行目に見出しを書く"""
        if sheet in self._ready_sheets:
            return
        if not await self._sheet_exists(client, sheet):
            await self._add_sheet(client, sheet, [titles])
        self._ready_sheets.add(sheet)


recorder = ExperimentRecorder()
