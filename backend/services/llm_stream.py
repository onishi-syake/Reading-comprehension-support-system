"""LLM の生成を少しずつ画面に送るための部品。

- complete：LLM を呼ぶ。on_delta を渡すとストリーミングで受け取り、届いた分ごとに on_delta を呼ぶ。
  渡さなければ従来どおり全文を一度に受け取る。どちらも全文を返す
- StreamJob：1つの生成の進み具合。生成は裏の処理で進め、画面との接続が切れても最後まで行う。
  画面は何度つなぎ直しても、最初から今までの分を受け取り、続きを待てる（開き直したときに使う）
"""
import asyncio
import json
from typing import Awaitable, Callable, Optional

Delta = Callable[[str], Awaitable[None]]


async def complete(client, model: str, messages: list, on_delta: Optional[Delta] = None) -> str:
    # temperature と出力の上限は指定しない（llm_config.py を参照）
    if on_delta is None:
        response = await client.chat.completions.create(model=model, messages=messages)
        return response.choices[0].message.content
    stream = await client.chat.completions.create(model=model, messages=messages, stream=True)
    parts = []
    async for chunk in stream:
        delta = chunk.choices[0].delta.content if chunk.choices else None
        if delta:
            parts.append(delta)
            await on_delta(delta)
    return "".join(parts)


class StreamJob:
    def __init__(self):
        self.text = ""
        self.done = False
        self.error: Optional[str] = None
        self.result = None  # 生成し終えた全文（前後の空白を除いたもの）
        self.task: Optional[asyncio.Task] = None
        self._cond = asyncio.Condition()

    async def append(self, delta: str) -> None:
        async with self._cond:
            self.text += delta
            self._cond.notify_all()

    async def _finish(self, error: Optional[str] = None) -> None:
        async with self._cond:
            self.done = True
            self.error = error
            self._cond.notify_all()

    @classmethod
    def finished(cls, text: str, result) -> "StreamJob":
        """生成し終えた状態のもの（サーバーの再起動の後に、保存した結果から作る）"""
        job = cls()
        job.text, job.result, job.done = text, result, True
        return job

    def start(self, make_coro: Callable[["StreamJob"], Awaitable[str]]) -> "StreamJob":
        """生成を裏で始める。make_coro は job.append を on_delta として使い、全文を返す"""
        async def run():
            try:
                result = await make_coro(self)
                # ストリーミングせずに文章が決まった場合（未知概念がないときの定型文など）も画面に届ける
                if not self.text and result:
                    await self.append(result)
                self.result = (result or "").strip()
                await self._finish()
                return self.result
            except Exception as e:
                await self._finish(str(e))
                raise
        self.task = asyncio.ensure_future(run())
        return self

    async def wait(self) -> str:
        """全文ができるまで待つ（少しずつ表示しない従来の画面用）"""
        return await asyncio.shield(self.task)

    async def ndjson(self):
        """画面へ送る形式：1行1つの JSON。{"delta": 追加の文字} を続け、最後に {"done": true} か {"error": 理由}"""
        sent = 0
        while True:
            async with self._cond:
                await self._cond.wait_for(lambda: len(self.text) > sent or self.done)
                chunk, finished, error = self.text[sent:], self.done, self.error
                sent = len(self.text)
            if chunk:
                yield json.dumps({"delta": chunk}, ensure_ascii=False) + "\n"
            if finished and sent == len(self.text):
                if error:
                    yield json.dumps({"error": error}, ensure_ascii=False) + "\n"
                else:
                    yield json.dumps({"done": True}) + "\n"
                return
