"""評価実験の割り当てと進み具合。

- 条件と論文の順番は、Williams 計画とグレコ・ラテン方格を参考に作った10通り。
  各回に出る条件・論文、条件と論文の組み合わせ25通り、条件・論文それぞれの前後の組み合わせ20通りが、
  10通りを同じ人数ずつ割り当てたときに均等になる
- 協力者ID と順番（1〜10）の対応は、スプレッドシートの「割り当て」シートに書く。
  シートがなければ P01〜P30 を順番1〜10に3周で対応させて作る。途中でやめた人が出たら、
  実験者が新しい ID を足して同じ順番を書く
- 共通の URL（/experiment）から来た人は、同意した時点で ID を自動で割り振る（assign_new_participant）。
  ID は割り当てのシートにある最大の番号の次、順番はそれまでに割り振った人数が最も少ないもの（同数なら小さい番号）。
  割り振った行には3列目に時刻を書く。人数として数えるのは、3列目に時刻がある行と、
  同意のシートに「同意する」がある ID だけ（シートの初期値として作った P01〜P30 などの行は、使われるまで数えない）
- 本番（P）は RECRUIT_LIMIT 人を割り振ったら締め切る（新しい ID を振らない）。
  途中でやめた人は、実験者が割り当てのシートの4列目（状態）に「中止」と書く。その行は人数から外れ、
  空いた枠（その人の順番）が次に同意した人に割り振られる。「中止」の ID では、続きから進められない
- 進み具合（何回目まで終えたか、今どの回のどの段階か）はメモリに持ち、
  再起動で消えたときは「時刻」シートの「テスト完了」の行から終えた回数を戻す
"""
import asyncio
import json
import os
import re
from datetime import datetime
from pathlib import Path

from services.experiment_recorder import recorder, sheet_name, is_test_participant, JST

# 条件（A〜E）。順番の表の 0〜4 に対応する
CONDITIONS = ["proposed", "simplify", "summarize", "gpt", "original"]

# 論文（①〜⑤）。順番の表の 0〜4 に対応する。PDF は backend/papers/ に置く（公開の場所には置かない）
PAPERS = [
    {"title": "マイクロサービスにおけるコードクローンの言語間分析", "file": "p1_codeclone.pdf"},
    {"title": "ファジングのための正確で高速なプロセススナップショットのWindows低レベルユーザランド実装", "file": "p2_fuzzing.pdf"},
    {"title": "ケプストラム法を用いた病的音声の検出", "file": "p3_pathological_voice.pdf"},
    {"title": "単語の出現頻度と類似性に基づいたトピックモデル洗練化手法", "file": "p4_topic_model.pdf"},
    {"title": "並列Actorと優先度付き経験再生を用いた深層強化学習によるぷよぷよAI", "file": "p5_puyopuyo.pdf"},
]
PAPERS_DIR = Path(__file__).resolve().parent.parent / "papers"
# 非公開のデータ（テストの問題と正答、同意書、アンケート項目）。リポジトリには入れない
PRIVATE_DIR = Path(__file__).resolve().parent.parent / "experiment_private"
CONSENT_PDF = PRIVATE_DIR / "consent.pdf"
QUESTION_TYPE_LABELS = {"shallow": "浅い理解", "integrated": "統合的理解"}
CHOICE_LABELS = ["A", "B", "C", "D"]
UNKNOWN_CHOICE = "unknown"  # 「分からない」。誤答として扱う

ROUNDS = 5
ORDER_COUNT = 10
# Williams 計画の基本の並び。順番1〜5はこれをずらしたもの、順番6〜10はその逆順
BASE = [0, 1, 4, 2, 3]

ASSIGNMENT_SHEET = "割り当て"
DEFAULT_PARTICIPANTS = 30
DEFAULT_TEST_PARTICIPANTS = 10  # テスト用の ID（T01〜T10）
ASSIGNMENT_HEADER = ["協力者ID", "順番", "割り振った時刻", "状態"]
WITHDRAWN_MARK = "中止"  # 割り当てのシートの4列目（状態）に実験者が書く。途中でやめた人
# 割り振る人数の上限。テスト（T）は既定で上限なし（締め切りの動作を確かめるときだけ TEST_RECRUIT_LIMIT で決める）
RECRUIT_LIMIT = 30
TEST_RECRUIT_LIMIT = int(os.getenv("TEST_RECRUIT_LIMIT", "0") or 0) or None


def sequence(order_no: int) -> list:
    """順番（1〜10）の5回分を [(条件, 論文の番号), ...] で返す"""
    if not 1 <= order_no <= ORDER_COUNT:
        raise ValueError(f"順番は1〜{ORDER_COUNT}です: {order_no}")
    i = (order_no - 1) % 5
    rows = [(CONDITIONS[(i + b) % 5], (2 * i + b) % 5) for b in BASE]
    return rows if order_no <= 5 else list(reversed(rows))


def default_order(participant_id: str):
    """P001 → 1、…、P010 → 10、P011 → 1 のように、ID の番号から順番を決める（シートの初期値と手元での開発用）"""
    m = re.fullmatch(r"[PT](\d+)", participant_id)
    if not m or int(m.group(1)) < 1:
        return None
    return (int(m.group(1)) - 1) % ORDER_COUNT + 1


def is_withdrawn_row(row: list) -> bool:
    return len(row) >= 4 and row[3].strip() == WITHDRAWN_MARK


def plan_assignment(rows: list, agreed_ids: set, prefix: str, limit=None):
    """次に割り振る (協力者ID, 順番) を決める。上限（limit）に達していたら None。
    rows：割り当てのシートの行（見出しを除く）、agreed_ids：同意のシートで「同意する」の ID、prefix：P か T。
    「中止」の行は人数に数えないので、その人の順番が空き、人数が最も少ない順番として次の人に割り振られる"""
    max_no = 0
    counts = {n: 0 for n in range(1, ORDER_COUNT + 1)}
    for row in rows:
        pid = row[0].strip() if row else ""
        m = re.fullmatch(re.escape(prefix) + r"(\d+)", pid)
        if not m:
            continue
        max_no = max(max_no, int(m.group(1)))
        order = row[1].strip() if len(row) >= 2 else ""
        used = (len(row) >= 3 and row[2].strip()) or pid in agreed_ids
        if used and not is_withdrawn_row(row) and order.isdigit() and int(order) in counts:
            counts[int(order)] += 1
    if limit is not None and sum(counts.values()) >= limit:
        return None
    order_no = min(counts, key=lambda n: (counts[n], n))
    return f"{prefix}{max_no + 1:03d}", order_no


class ExperimentState:
    def __init__(self):
        self.orders: dict = {}        # 協力者ID → 順番
        self.participants: dict = {}  # 協力者ID → {"completed": 終えた回数, "active": 今の回の情報 or None}
        # 同意した人に ID を割り振る処理を、1人ずつ順に行う（同時に同意しても同じ ID にならないように）
        self._assign_lock = asyncio.Lock()
        self._local_rows: list = []   # 手元での開発（スプレッドシートなし）で割り振った行

    async def _plan(self, prefix: str):
        """割り当てと同意のシートを読み、次に割り振る (協力者ID, 順番) を返す。締め切っていたら None"""
        limit = TEST_RECRUIT_LIMIT if prefix == "T" else RECRUIT_LIMIT
        if not recorder.spreadsheet_id:
            return plan_assignment([r for r in self._local_rows if r[0].startswith(prefix)], set(), prefix, limit)
        rows = (await recorder.read_sheet(sheet_name(ASSIGNMENT_SHEET, prefix)))[1:]
        agreed = {row[1] for row in (await recorder.read_sheet(sheet_name("同意", prefix)))[1:]
                  if len(row) >= 7 and row[6] == "同意する"}
        return plan_assignment(rows, agreed, prefix, limit)

    async def recruitment_open(self, test: bool) -> bool:
        """まだ新しい協力者を受け付けているか（参加の条件の確認の前に見る）"""
        return await self._plan("T" if test else "P") is not None

    async def is_withdrawn(self, participant_id: str) -> bool:
        """割り当てのシートで「中止」と書かれた ID か（実験者が書くので、毎回シートを読む）"""
        if not recorder.spreadsheet_id:
            return False
        rows = (await recorder.read_sheet(sheet_name(ASSIGNMENT_SHEET, participant_id)))[1:]
        return any(row and row[0].strip() == participant_id and is_withdrawn_row(row) for row in rows)

    async def assign_new_participant(self, test: bool):
        """同意した人に、新しい協力者ID と順番を割り振り、割り当てのシートに書く。
        (ID, 順番) を返す。締め切っていたら None（何も書かない）"""
        prefix = "T" if test else "P"
        async with self._assign_lock:
            now = datetime.now(JST).isoformat(timespec="seconds")
            planned = await self._plan(prefix)
            if planned is None:
                return None
            pid, order_no = planned
            if not recorder.spreadsheet_id:
                self._local_rows.append([pid, str(order_no), now])
            else:
                await recorder.append_rows_now(sheet_name(ASSIGNMENT_SHEET, prefix), ASSIGNMENT_HEADER,
                                               [[pid, str(order_no), now]])
            self.orders[pid] = order_no
            self.participants[pid] = {"completed": 0, "active": None,
                                      "consented": None, "questionnaire_done": False}
            return pid, order_no

    async def get_order(self, participant_id: str):
        """協力者ID の順番を返す。登録されていなければ None"""
        if participant_id in self.orders:
            return self.orders[participant_id]
        if not recorder.spreadsheet_id:
            # 手元での開発：スプレッドシートがないので ID の番号から決める
            order = default_order(participant_id)
        else:
            # テスト用の ID（T で始まる）は「割り当て（テスト）」のシートで、T01〜T10 を初期値にする
            prefix, count = ("T", DEFAULT_TEST_PARTICIPANTS) if is_test_participant(participant_id) \
                else ("P", DEFAULT_PARTICIPANTS)
            assignment_sheet = sheet_name(ASSIGNMENT_SHEET, participant_id)
            await recorder.create_sheet_with_rows(assignment_sheet, [["協力者ID", "順番"]] + [
                [f"{prefix}{n:03d}", str(default_order(f"{prefix}{n:03d}"))] for n in range(1, count + 1)])
            order = None
            for row in (await recorder.read_sheet(assignment_sheet))[1:]:
                if len(row) >= 2 and row[0].strip() == participant_id and row[1].strip().isdigit():
                    order = int(row[1].strip())
            if order is not None and not 1 <= order <= ORDER_COUNT:
                order = None
        if order is not None:
            self.orders[participant_id] = order
        return order

    async def get_progress(self, participant_id: str) -> dict:
        if participant_id not in self.participants:
            completed = 0
            # 再起動で消えたときは、時刻のシートの「テスト完了」から終えた回数を戻す
            for row in (await recorder.read_sheet(sheet_name("時刻", participant_id)))[1:]:
                # 列：時刻, 協力者ID, 回目, 条件, セッションID, 論文ファイル名, 順番, 出来事, 詳細
                if len(row) >= 8 and row[1] == participant_id and row[7] == "テスト完了" and row[2].isdigit():
                    completed = max(completed, int(row[2]))
            # 同意とアンケートを済ませたかも、シートから戻す
            consented = None
            for row in (await recorder.read_sheet(sheet_name("同意", participant_id)))[1:]:
                if len(row) >= 7 and row[1] == participant_id:
                    consented = row[6] == "同意する"
            questionnaire_done = any(
                len(row) >= 2 and row[1] == participant_id
                for row in (await recorder.read_sheet(sheet_name("アンケート", participant_id)))[1:])
            self.participants[participant_id] = {
                "completed": completed, "active": None,
                # None：まだ答えていない、True：同意した、False：同意しなかった
                "consented": consented, "questionnaire_done": questionnaire_done,
            }
        return self.participants[participant_id]


state = ExperimentState()


def paper_path(paper_index: int) -> Path:
    return PAPERS_DIR / PAPERS[paper_index]["file"]


def record_event(participant_id: str, order_no, round_no, condition: str, paper_index, what: str,
                 detail: str = "", session_id: str = "") -> None:
    """時刻のシートに1行残す"""
    session = {
        "participant_id": participant_id,
        "round": round_no if round_no is not None else "",
        "paper_filename": PAPERS[paper_index]["file"] if paper_index is not None else "",
    }
    recorder.record("timeline", session_id, session, condition or "",
                    order_no=order_no, what=what, detail=detail)


def load_test(paper_index: int):
    """論文の理解度確認テスト（問題、選択肢、正答）。まだ作っていなければ None"""
    # 理解度確認テストは comprehension/ に置く（tests/ は .gcloudignore の除外に当たり、本番に届かないため。12-16）
    path = PRIVATE_DIR / "comprehension" / (Path(PAPERS[paper_index]["file"]).stem + ".json")
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def load_consent() -> dict:
    """同意のページの文面。説明文書（説明文書.md）の各項目を sections に入れ、
    □を置く項目（項目2〜17と問い合わせ先）に1から番号（check）を付ける"""
    path = PRIVATE_DIR / "consent.json"
    consent = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    consent["sections"] = _explanation_sections()
    return consent


def _explanation_sections() -> list:
    path = PRIVATE_DIR / "説明文書.md"
    if not path.exists():
        return []
    text = re.sub(r"<!--.*?-->", "", path.read_text(encoding="utf-8"), flags=re.S)
    sections, current = [], None
    for line in text.splitlines():
        heading = re.match(r"^#{2,3}\s+(.*)$", line)
        if heading:
            title = heading.group(1).strip()
            if title == "この研究について":
                continue
            current = {"title": title, "lines": []}
            sections.append(current)
        elif current is not None and line.strip():
            current["lines"].append(line.rstrip())
    n = 0
    for s in sections:
        # 項目1（研究計画名）はページの上に出すので□を置かない
        if s["title"].startswith("1．"):
            s["check"] = None
        else:
            n += 1
            s["check"] = n
    return sections


def consent_check_count() -> int:
    return sum(1 for s in _explanation_sections() if s["check"])


def contact_email() -> str:
    """説明文書の問い合わせ先のメールアドレス（「E-mail：」の行）。見つからなければ空"""
    path = PRIVATE_DIR / "説明文書.md"
    if not path.exists():
        return ""
    m = re.search(r"^E-mail：\s*(\S+)", path.read_text(encoding="utf-8"), flags=re.M)
    return m.group(1) if m else ""


CLOSED_MESSAGE = "この実験の協力者の募集は終了しました。ご協力いただこうとしてくださり、ありがとうございました。"


def withdrawn_message() -> str:
    email = contact_email()
    where = f"問い合わせ先（{email}）" if email else "問い合わせ先"
    return f"参加の期限を過ぎました。お手数ですが、{where}までご連絡ください。"


def load_payment_form_url() -> str:
    """謝金の手続きのフォーム（実験のシステムとは別の Google フォーム）の URL。未設定なら空"""
    path = PRIVATE_DIR / "payment.json"
    if not path.exists():
        return ""
    return json.loads(path.read_text(encoding="utf-8")).get("form_url", "")


def load_questionnaire() -> list:
    path = PRIVATE_DIR / "questionnaire.json"
    if not path.exists():
        return []
    return json.loads(path.read_text(encoding="utf-8")).get("items", [])
