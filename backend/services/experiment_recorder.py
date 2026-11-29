"""実験記録を Cloud Logging（標準出力）と Google スプレッドシートに残す。

- 標準出力には必ず1行の JSON を出す（スプレッドシートへの書き込みに失敗したときの控え）
- スプレッドシートには、記録の種類ごとのシートに1件1行で追記する。書き込みは裏で行い、実験協力者を待たせない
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
UNSET = "未設定"

CONDITION_LABELS = {
    "proposed": "提案手法",
    "gpt": "GPT自由使用",
    "simplify": "平易化",
    "summarize": "要約",
}

COMMON_COLUMNS = [("timestamp", "時刻"), ("participant_id", "協力者ID"), ("condition", "条件"),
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
}


def _cell(key, value):
    if value is None:
        return ""
    if key == "understands":
        return "分かる" if value else "分からない"
    if key == "is_main_concept":
        return "はい" if value else "いいえ"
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
        # 書き込みは順に1件ずつ行い、行の順番を時刻順に保つ
        self._write_lock = asyncio.Lock()
        # 裏で動く書き込みを参照しておく（途中で回収されないように）
        self._tasks: set = set()

    def record(self, event: str, session_id: str, session: dict, condition: str, **data) -> None:
        """記録を1件残す。標準出力にはすぐ出し、スプレッドシートへは裏で書く"""
        entry = {
            "event": event,
            "timestamp": datetime.now(JST).isoformat(timespec="milliseconds"),
            "participant_id": session.get("participant_id") or UNSET,
            "condition": CONDITION_LABELS.get(condition, condition),
            "session_id": session_id,
            "paper_filename": session.get("paper_filename", ""),
            **data,
        }
        print(json.dumps({"experiment_record": entry}, ensure_ascii=False), flush=True)

        if not self.spreadsheet_id or event not in SHEETS:
            return
        try:
            task = asyncio.get_running_loop().create_task(self._append(event, entry))
        except RuntimeError:
            return
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _append(self, event: str, entry: dict) -> None:
        sheet, columns = SHEETS[event]
        columns = COMMON_COLUMNS + columns
        row = [_cell(key, entry.get(key)) for key, _ in columns]
        try:
            async with self._write_lock:
                async with httpx.AsyncClient(timeout=30) as client:
                    headers = {"Authorization": f"Bearer {await self._get_token(client)}"}
                    await self._ensure_sheet(client, headers, sheet, [title for _, title in columns])
                    url = (f"{SHEETS_API}/{self.spreadsheet_id}/values/{quote(sheet)}!A1:append"
                           "?valueInputOption=RAW&insertDataOption=INSERT_ROWS")
                    res = await client.post(url, headers=headers, json={"values": [row]})
                    res.raise_for_status()
        except Exception as e:
            # 記録の失敗で実験を止めない。標準出力の控えから取り戻せる
            print(json.dumps({"experiment_record_sheet_error": {
                "event": event, "session_id": entry.get("session_id"),
                "timestamp": entry.get("timestamp"), "error": str(e)}}, ensure_ascii=False), flush=True)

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

    async def _ensure_sheet(self, client: httpx.AsyncClient, headers: dict, sheet: str, titles: list) -> None:
        """シートがなければ作り、1行目に見出しを書く"""
        if sheet in self._ready_sheets:
            return
        res = await client.get(f"{SHEETS_API}/{self.spreadsheet_id}",
                               headers=headers, params={"fields": "sheets.properties.title"})
        res.raise_for_status()
        existing = {s["properties"]["title"] for s in res.json().get("sheets", [])}
        if sheet not in existing:
            res = await client.post(f"{SHEETS_API}/{self.spreadsheet_id}:batchUpdate", headers=headers,
                                    json={"requests": [{"addSheet": {"properties": {
                                        "title": sheet, "gridProperties": {"frozenRowCount": 1}}}}]})
            res.raise_for_status()
            res = await client.put(
                f"{SHEETS_API}/{self.spreadsheet_id}/values/{quote(sheet)}!A1?valueInputOption=RAW",
                headers=headers, json={"values": [titles]})
            res.raise_for_status()
        self._ready_sheets.add(sheet)


recorder = ExperimentRecorder()
