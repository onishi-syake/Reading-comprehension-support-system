'use client';

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import KnowledgeAssessment, { KNOWLEDGE_CRITERION } from '@/components/KnowledgeAssessment';
import PrerequisiteText from '@/components/PrerequisiteText';
import ComparisonText from '@/components/ComparisonText';
import GptChat from '@/components/GptChat';
import ChatBot from '@/components/ChatBot';
import ComprehensionTest from '@/components/ComprehensionTest';
import { ConsentScreen, EligibilityScreen, QuestionnaireScreen } from '@/components/ExperimentIntro';
import {
  ExperimentCondition,
  ExperimentEvent,
  ExperimentStage,
  ExperimentStatus,
  experimentPaperUrl,
  extractConcepts,
  getExperimentStatus,
  getRecruitment,
  getPaymentFormUrl,
  participantId,
  sendExperimentEvent,
  startExperimentRound,
} from '@/lib/api';

// 評価実験のページ。協力者は URL を開き、5回の「説明 → 読解 → テスト」を1人で進める。
// 休憩は、テストを終えてから次の回の「開始」を押すまでの間だけ取れる。
// - 共通の URL（/experiment）：参加の条件の確認 → 同意 の順に進み、同意した時点で協力者ID が割り振られる。
//   割り振られた ID はブラウザに覚えさせ、URL を /experiment?pid=P31 のように書き換える。
//   同じブラウザで共通の URL を開き直したときは、覚えた ID の続きから進める
// - /experiment?test=1：動作確認用。共通の URL と同じ流れで、T で始まる ID をテスト用のシートに割り振る
// - /experiment?pid=P01：割り当てのシートにある ID の続きから進める

const PAPER_WINDOW_NAME = 'experiment-paper';
// 共通の URL で割り振られた ID を覚えておく場所（動作確認用とは分ける）
const storedPidKey = (test: boolean) => (test ? 'experiment_pid_test' : 'experiment_pid');

type Screen =
  | 'loading'
  | 'error'
  | 'eligibility'
  | 'ineligible'
  | 'consent'
  | 'questionnaire'
  | 'declined'
  | 'notice'
  | 'before'
  | 'preparing'
  | 'round'
  | 'done';

// 各回の開始前に出す、条件ごとの説明（条件の名前は協力者に見せない）
const CONDITION_GUIDE: Record<ExperimentCondition, string[]> = {
  proposed: [
    'はじめに、論文に出てくる用語について、自分の言葉で説明できるかどうかを1つずつ質問します。「はい」か「いいえ」で、正直に答えてください。',
    'その後、論文を読むために必要な知識を、あなたに合わせて説明した文章（前提知識文）が表示されます。前提知識文を読んでから、論文を読んでください。',
    '「論文を開く」は、前提知識文が表示されると押せるようになります。',
    '前提知識文や論文を読んでいる間は、前提知識文の右側（画面の幅が狭いときは下）にあるチャットで、分からないことを質問できます。',
  ],
  simplify: [
    'この画面に、論文を平易な言葉で書き直した文章が表示されます。',
    '必要に応じて平易化した文章を参照しながら、論文を読んでください。',
  ],
  summarize: [
    'この画面に、論文の要約が表示されます。',
    '必要に応じて要約を参照しながら、論文を読んでください。',
  ],
  gpt: [
    'この画面で、GPT に質問できます。GPT には、この回の論文があらかじめ渡してあります。',
    '必要に応じて GPT に自由に質問しながら、論文を読んでください。',
  ],
  original: ['この回は、論文だけを読みます。'],
};

// 論文のウィンドウについての説明（開始前の画面と読解の画面の両方に出す）
const PAPER_WINDOW_NOTE =
  'ブラウザを全画面表示にしている場合、論文は別のウィンドウではなく新しいタブで開きます。その場合は、タブを切り替えて論文とこの画面を行き来してください。';

// 開始前の画面で、条件ごとの説明の後に出す（全条件で共通）
const COMMON_GUIDE = [
  '論文は、「開始」の後に表示される「論文を開く」を押すと、別のウィンドウで開きます。',
  'ブラウザを全画面表示にしている場合は、新しいタブで開きます。その場合は、タブを切り替えて論文とこの画面を行き来してください。',
  '論文を読み終えたら「読み終えた」を押してください。その後、論文の内容についての理解度確認テストに答えます。',
];

// ほかのものを使わないことと、回の途中で休憩を取らないことは、赤字で目立たせる（12-22）
const NO_OTHER_TOOLS_RULE = '論文とこの画面以外のもの（ほかの生成AI、検索、辞書など）は使わないでください。';
const NO_BREAK_RULE = '「開始」を押してから理解度確認テストを終えるまでは、休憩を取らないでください。';
const EMPHASIZED_RULES = [NO_OTHER_TOOLS_RULE, NO_BREAK_RULE];

const COMMON_RULES = [
  NO_OTHER_TOOLS_RULE,
  '論文のファイルを保存したり、印刷したりしないでください。',
  NO_BREAK_RULE,
  '「読み終えた」を押すと、論文と支援の画面は閉じ、テストの間は見られません。',
];

export default function ExperimentPage() {
  const [pid, setPid] = useState('');
  const [testMode, setTestMode] = useState(false);
  const [status, setStatus] = useState<ExperimentStatus | null>(null);
  const [screen, setScreen] = useState<Screen>('loading');
  const [error, setError] = useState('');
  // 締め切った後や、実験者が中止とした ID で開いたときに出す画面の見出しと文面
  const [notice, setNotice] = useState({ title: '', message: '' });
  const [round, setRound] = useState(1);
  const [stage, setStage] = useState<ExperimentStage>('reading');
  const [sessionId, setSessionId] = useState('');
  const startingRef = useRef(false);
  // 論文は別のウィンドウで開く。「読み終えた」でそのウィンドウを閉じる
  const paperWindowRef = useRef<Window | null>(null);
  // この回で論文を開いたか。開くまで「読み終えた」は押せない（サーバーも、論文を配っていない回は受け付けない）
  const [paperOpened, setPaperOpened] = useState(false);

  // 割り当てと進み具合から、次に出す画面を決める（同じ URL を開き直したら続きから）
  const route = useCallback((s: ExperimentStatus) => {
    setStatus(s);
    // 初めて開いたときは、同意 → 事前アンケート → 1回目、の順に進む
    if (s.consented === false) {
      setScreen('declined');
    } else if (s.consented === null) {
      setScreen('consent');
    } else if (!s.questionnaire_done) {
      setScreen('questionnaire');
    } else if (s.completed >= s.rounds.length) {
      setScreen('done');
    } else if (s.active) {
      const active = s.active;
      const resume = () => {
        setRound(active.round);
        setStage(active.stage);
        setSessionId(active.session_id);
        setPaperOpened(Boolean(active.paper_opened));
        setScreen('round');
      };
      // 提案手法の回を知識確認の段階で開き直したときは、用語の抽出を先に済ませる。
      // 抽出が済んでいれば同じ結果が返り、失敗していればやり直す（失敗したまま知識確認へ進むと、質問が出ずに飛ばされる）
      if (s.rounds[active.round - 1]?.condition === 'proposed' && active.stage === 'assessment') {
        setScreen('preparing');
        extractConcepts(active.session_id)
          .then(resume)
          .catch((err) => {
            console.error('用語の抽出に失敗', err);
            setError('開始の準備に失敗しました。ページを開き直してください。');
            setScreen('error');
          });
      } else {
        resume();
      }
    } else {
      setRound(s.completed + 1);
      setScreen('before');
    }
  }, []);

  // 共通の URL で割り振った（または覚えていた）ID に切り替える。URL を ?pid=… に書き換える
  const adoptPid = (id: string, test: boolean) => {
    try {
      window.localStorage.setItem(storedPidKey(test), id);
    } catch {
      // 覚えられなくても、書き換えた URL から開き直せる
    }
    window.history.replaceState(null, '', `${window.location.pathname}?pid=${encodeURIComponent(id)}`);
    setPid(id);
  };

  const showNotice = (title: string, message: string) => {
    setNotice({ title, message });
    setScreen('notice');
  };

  // 締め切っていなければ参加の条件の確認へ、締め切っていれば終了の画面へ
  const startEligibility = (test: boolean) => {
    getRecruitment(test)
      .then((r) => (r.open ? setScreen('eligibility') : showNotice('募集は終了しました', r.message)))
      .catch(loadError);
  };

  const loadError = (err: any) => {
    // 実験者が中止とした ID（サーバーが 403 と案内の文面を返す）
    if (err.response?.status === 403 && err.response?.data?.detail) {
      showNotice('実験は終了です', err.response.data.detail);
      return;
    }
    setError(err.response?.data?.detail || '読み込みに失敗しました。時間をおいて開き直してください。');
    setScreen('error');
  };

  // 最初に、割り当てと進み具合を読む
  useEffect(() => {
    const id = participantId();
    if (id) {
      setPid(id);
      getExperimentStatus(id).then(route).catch(loadError);
      return;
    }
    // 共通の URL：このブラウザで割り振った ID があれば続きから、なければ参加の条件の確認から
    const test = new URLSearchParams(window.location.search).get('test') === '1';
    setTestMode(test);
    let stored = '';
    try {
      stored = window.localStorage.getItem(storedPidKey(test)) ?? '';
    } catch {
      stored = '';
    }
    if (!stored) {
      startEligibility(test);
      return;
    }
    getExperimentStatus(stored)
      .then((s) => {
        adoptPid(stored, test);
        route(s);
      })
      .catch((err) => {
        if (err.response?.status === 404) {
          window.localStorage.removeItem(storedPidKey(test));
          startEligibility(test);
        } else {
          loadError(err);
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 同意した時点で割り振られた ID に切り替え、事前アンケートへ進む
  const handleRegistered = (id: string) => {
    adoptPid(id, testMode);
    getExperimentStatus(id)
      .then((s) => {
        setStatus(s);
        setScreen('questionnaire');
      })
      .catch(loadError);
  };

  const condition = status?.rounds[round - 1]?.condition;

  const postEvent = useCallback(
    async (event: ExperimentEvent) => {
      const res = await sendExperimentEvent(pid, round, event);
      return res.stage;
    },
    [pid, round]
  );

  // 読解とテストの間は、画面を離れた・戻った時刻を残す（読解時間のぶれを後で確かめるため）
  useEffect(() => {
    if (screen !== 'round') return;
    const onChange = () => {
      postEvent(document.visibilityState === 'hidden' ? 'hidden' : 'visible').catch(() => {});
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, [screen, postEvent]);

  const handleStart = async () => {
    if (startingRef.current) return;
    startingRef.current = true;
    setScreen('preparing');
    try {
      const res = await startExperimentRound(pid, round);
      // 提案手法は、知識確認の前に論文から用語を取り出す（待ち時間も読解時間に入る）
      if (condition === 'proposed' && res.stage === 'assessment') {
        await extractConcepts(res.session_id);
      }
      setSessionId(res.session_id);
      setStage(res.stage);
      setPaperOpened(Boolean(res.paper_opened));
      setScreen('round');
    } catch (err: any) {
      // 回を始められない理由（順番違いなど、400番台）はそのまま出す。
      // 論文の読み込みや用語の抽出の失敗（500番台・接続エラー）は、詳しい内容を出さずに開き直す案内だけを出す
      console.error('回の開始に失敗', err);
      const status = err.response?.status;
      setError(status && status < 500 && err.response?.data?.detail
        ? err.response.data.detail
        : '開始の準備に失敗しました。ページを開き直してください。');
      setScreen('error');
    } finally {
      startingRef.current = false;
    }
  };

  const advance = async (event: ExperimentEvent) => {
    try {
      const next = await postEvent(event);
      if (next === 'done') {
        if (status && round >= status.rounds.length) {
          setScreen('done');
        } else {
          setRound(round + 1);
          setSessionId('');
          setScreen('before');
        }
      } else {
        setStage(next);
      }
    } catch (err: any) {
      // 論文を開かずに「読み終えた」を押した（サーバーが 409 を返す）。この回の画面にとどまる
      if (event === 'reading_done' && err.response?.status === 409) {
        setPaperOpened(false);
        window.alert(err.response.data?.detail || '論文を開いてから「読み終えた」を押してください。');
        return;
      }
      setError(err.response?.data?.detail || '送信に失敗しました。ページを開き直してください。');
      setScreen('error');
    }
  };

  const openPaper = () => {
    const w = Math.round(window.screen.availWidth / 2);
    const win = window.open(
      experimentPaperUrl(pid, round),
      PAPER_WINDOW_NAME,
      `popup=yes,width=${w},height=${window.screen.availHeight},left=0,top=0`
    );
    if (!win) {
      window.alert('論文のウィンドウを開けませんでした。ブラウザのポップアップのブロックを解除してから、もう一度押してください。');
      return;
    }
    paperWindowRef.current = win;
    win.focus();
    setPaperOpened(true);
    // 論文を開いた時刻を残す（前提知識文などを論文の前に読んでいた時間の目安。失敗しても読解は止めない）
    postEvent('paper_opened').catch(() => {});
  };

  const closePaper = () => {
    try {
      // ページを開き直した後は手元に参照がないので、同じ名前のウィンドウを探して閉じる
      const win = paperWindowRef.current ?? window.open('', PAPER_WINDOW_NAME);
      win?.close();
    } catch {
      // 閉じられなくても、サーバーはこの回の論文をもう返さない
    }
    paperWindowRef.current = null;
  };

  const handleReadingDone = () => {
    if (window.confirm('読み終えましたか？「OK」を押すと、論文のウィンドウが閉じ、論文と支援の画面には戻れません。')) {
      closePaper();
      advance('reading_done');
    }
  };

  if (screen === 'loading' || screen === 'preparing') {
    return (
      <Centered>
        <div className="flex flex-col items-center py-12">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mb-4"></div>
          <p className="text-gray-600">{screen === 'preparing' ? '準備しています...' : '読み込んでいます...'}</p>
        </div>
      </Centered>
    );
  }

  if (screen === 'error') {
    return (
      <Centered>
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded">{error}</div>
      </Centered>
    );
  }

  if (screen === 'eligibility') {
    return (
      <Centered>
        <EligibilityScreen onDone={(eligible) => setScreen(eligible ? 'consent' : 'ineligible')} />
      </Centered>
    );
  }

  if (screen === 'ineligible') {
    return (
      <Centered>
        <h2 className="text-2xl font-bold text-gray-800 mb-4">実験は終了です</h2>
        <p className="text-gray-700">参加の条件に当てはまらないため、ここで終了します。ご協力ありがとうございました。</p>
      </Centered>
    );
  }

  if (screen === 'consent') {
    return (
      <Centered>
        <ConsentScreen
          pid={pid}
          test={testMode}
          onDone={(ok, assignedPid) => {
            if (ok && assignedPid) handleRegistered(assignedPid);
            else setScreen(ok ? 'questionnaire' : 'declined');
          }}
          onClosed={(message) => showNotice('募集は終了しました', message)}
        />
      </Centered>
    );
  }

  if (screen === 'questionnaire') {
    return (
      <Centered>
        <ParticipantIdNote pid={pid} />
        <QuestionnaireScreen pid={pid} onDone={() => setScreen('before')} />
      </Centered>
    );
  }

  if (screen === 'notice') {
    return (
      <Centered>
        <h2 className="text-2xl font-bold text-gray-800 mb-4">{notice.title}</h2>
        <p className="text-gray-700">{notice.message}</p>
      </Centered>
    );
  }

  if (screen === 'declined') {
    return (
      <Centered>
        <h2 className="text-2xl font-bold text-gray-800 mb-4">実験は終了です</h2>
        <p className="text-gray-700">同意いただけなかったため、実験はここで終わります。このページを閉じてください。</p>
      </Centered>
    );
  }

  if (screen === 'done') {
    return (
      <Centered>
        <h2 className="text-2xl font-bold text-gray-800 mb-4">実験は終了です</h2>
        <p className="text-gray-700 mb-6">ご協力ありがとうございました。</p>
        <PaymentFormLink pid={pid} />
      </Centered>
    );
  }

  const total = status?.rounds.length ?? 5;

  if (screen === 'before' && condition) {
    return (
      <Centered>
        <p className="text-sm text-gray-500 mb-1">
          第{round}回（全{total}回）
        </p>
        <h2 className="text-2xl font-bold text-gray-800 mb-6">この回の進め方</h2>
        <ParticipantIdNote pid={pid} />
        {round > 1 && (
          <div className="bg-blue-50 border border-blue-200 text-blue-900 px-4 py-3 rounded mb-6">
            ここで休憩を取ってかまいません。準備ができたら「開始」を押してください。
          </div>
        )}
        <ul className="list-disc pl-6 space-y-2 text-gray-800 mb-6">
          {CONDITION_GUIDE[condition].map((t, i) => (
            <li key={t}>
              {t}
              {/* 提案手法の回は、質問の答え方の直後に「はい」の目安と例を置く */}
              {condition === 'proposed' && i === 0 && (
                <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4 space-y-2 mt-3">
                  <p>
                    <strong>「はい」の目安:</strong> {KNOWLEDGE_CRITERION}
                  </p>
                  <p>
                    <strong>例（「検索エンジン」の場合）</strong>
                  </p>
                  <ul className="list-disc pl-6 space-y-1">
                    <li>はい：「入力した言葉に関係するWebページを探して、一覧で見せてくれる仕組み」のように説明できる</li>
                    <li>いいえ：名前は知っているが、何をするものかは説明できない</li>
                  </ul>
                </div>
              )}
            </li>
          ))}
        </ul>
        <div className="space-y-2 text-gray-800 mb-6">
          {COMMON_GUIDE.map((t, i) => (
            <Fragment key={t}>
              <p>{t}</p>
              {/* 論文を開かずに支援の文章だけで進めないように、開き方の説明の直後に示す（元論文条件は支援がないので後半だけ） */}
              {i === 0 && (
                <p>
                  {condition !== 'original' && (
                    <span className="text-red-600 font-semibold">支援の文章だけでなく、必ず論文を開いて読んでください。</span>
                  )}
                  論文を開くまで「読み終えた」は押せません。
                </p>
              )}
            </Fragment>
          ))}
        </div>
        <h3 className="font-semibold text-gray-800 mb-2">守っていただくこと</h3>
        <ul className="list-disc pl-6 space-y-2 text-gray-800 mb-8">
          {COMMON_RULES.map((t) => (
            <li key={t} className={EMPHASIZED_RULES.includes(t) ? 'text-red-600 font-semibold' : undefined}>
              {t}
            </li>
          ))}
        </ul>
        <button
          onClick={handleStart}
          className="w-full py-3 px-6 rounded-lg font-semibold text-white bg-blue-600 hover:bg-blue-700 transition-colors"
        >
          開始
        </button>
      </Centered>
    );
  }

  // ---- 回の途中（知識確認、読解、テスト） ----
  if (!condition || !sessionId) return null;

  if (stage === 'test') {
    // 理解度確認テスト。送信すると、その回が終わって次の回の開始前の画面に進む
    return (
      <Centered>
        <ComprehensionTest
          pid={pid}
          round={round}
          total={total}
          onDone={() => {
            if (status && round >= status.rounds.length) {
              setScreen('done');
            } else {
              setRound(round + 1);
              setSessionId('');
              setScreen('before');
            }
          }}
          onSkip={() => advance('test_done')}
        />
      </Centered>
    );
  }

  if (stage === 'assessment') {
    return (
      <Centered>
        <KnowledgeAssessment sessionId={sessionId} onComplete={() => advance('knowledge_check_done')} />
      </Centered>
    );
  }

  // 読解の画面：論文は別のウィンドウで開き、この画面には支援を出す（元論文条件は論文を開くボタンだけ）
  const showPaper = stage === 'reading';

  let support: React.ReactNode = null;
  if (condition === 'proposed') {
    support = (
      <PrerequisiteText
        sessionId={sessionId}
        onReset={() => {}}
        experimentMode
        onLoaded={() => advance('prerequisite_shown')}
      />
    );
  } else if (condition === 'simplify' || condition === 'summarize') {
    support = <ComparisonText sessionId={sessionId} task={condition} onReset={() => {}} experimentMode />;
  } else if (condition === 'gpt') {
    support = <GptChat sessionId={sessionId} onReset={() => {}} experimentMode />;
  }

  return (
    <main className="min-h-screen bg-gray-100">
      <header className="sticky top-0 z-40 flex items-center justify-between gap-4 px-4 py-2 bg-white border-b border-gray-200">
        <span className="text-sm text-gray-600">
          第{round}回（全{total}回）
        </span>
        <div className="flex items-center gap-3">
          {showPaper ? (
            <button
              onClick={openPaper}
              // 論文を開くまでは「論文を開く」を目立たせ、開いた後は「読み終えた」を目立たせる
              className={`py-2 px-6 rounded-lg font-semibold border border-blue-600 transition-colors ${
                paperOpened ? 'text-blue-700 bg-white hover:bg-blue-50' : 'text-white bg-blue-600 hover:bg-blue-700'
              }`}
            >
              論文を開く
            </button>
          ) : (
            <span className="text-sm text-gray-500">前提知識文が表示されると、論文を開けるようになります。</span>
          )}
          {showPaper && !paperOpened && (
            <span className="text-sm text-gray-500">論文を開くと、「読み終えた」を押せるようになります。</span>
          )}
          <button
            onClick={handleReadingDone}
            disabled={!showPaper || !paperOpened}
            className="py-2 px-6 rounded-lg font-semibold text-white bg-blue-600 hover:bg-blue-700 transition-colors disabled:bg-gray-300 disabled:cursor-not-allowed"
          >
            読み終えた
          </button>
        </div>
      </header>
      <div className={`${condition === 'proposed' ? 'max-w-7xl' : 'max-w-4xl'} mx-auto p-6`}>
        {showPaper && (
          <p className="text-sm text-gray-600 mb-4">
            論文は「論文を開く」を押すと、別のウィンドウで開きます。ウィンドウを閉じてしまった場合も、もう一度押せば開けます。
            {PAPER_WINDOW_NOTE}
          </p>
        )}
        {condition === 'proposed' ? (
          // 提案手法：左に前提知識文、右に質問チャット（幅が狭いときはチャットを下に置く）
          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_24rem] gap-6 items-start">
            <div className="bg-white rounded-lg shadow p-6">{support}</div>
            <div className="h-[32rem] lg:h-[calc(100vh-10rem)] lg:sticky lg:top-20">
              {showPaper ? (
                <ChatBot sessionId={sessionId} embedded />
              ) : (
                <div className="h-full bg-white rounded-xl border border-gray-200 flex items-center justify-center p-6 text-center text-sm text-gray-500">
                  前提知識文が表示されると、ここで質問できるようになります。
                </div>
              )}
            </div>
          </div>
        ) : support ? (
          <div className="bg-white rounded-lg shadow p-6">{support}</div>
        ) : (
          <div className="bg-white rounded-lg shadow p-6 text-gray-700">
            この回は、論文だけを読みます。読み終えたら「読み終えた」を押してください。
          </div>
        )}
      </div>
    </main>
  );
}

// 終了の画面の、謝金の手続きのフォームへのリンク。フォームは実験のシステムとは別で、回答は実験のデータと結びつかない
function PaymentFormLink({ pid }: { pid: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    getPaymentFormUrl(pid)
      .then(setUrl)
      .catch(() => setUrl(''));
  }, [pid]);
  if (url === null) return null;
  if (!url) {
    return <p className="text-gray-700">謝金の手続きについては、問い合わせ先までご連絡ください。</p>;
  }
  return (
    <div>
      <p className="text-gray-700 mb-4">
        謝金の手続きのため、下のボタンからフォームを開き、必要事項を入力してください。フォームの回答は、実験のデータとは結びつけずに別に保管します。入力が終わったら、このページを閉じてください。
      </p>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="block w-full text-center py-3 px-6 rounded-lg font-semibold text-white bg-blue-600 hover:bg-blue-700 transition-colors"
      >
        謝金の手続きのフォームを開く
      </a>
    </div>
  );
}

// 協力者ID と、開き直すときの URL（事前アンケートと各回の開始前に出す）
function ParticipantIdNote({ pid }: { pid: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    setUrl(`${window.location.origin}${window.location.pathname}?pid=${encodeURIComponent(pid)}`);
  }, [pid]);
  if (!pid) return null;
  return (
    <div className="bg-gray-50 border border-gray-300 rounded px-4 py-3 mb-6 text-gray-800">
      <p className="font-semibold">あなたの協力者IDは {pid} です。</p>
      <p className="text-sm mt-1">
        この画面を開き直すときは、このページのURL（協力者ID: {pid}）を使ってください。
      </p>
      {url && <p className="text-sm mt-1 break-all text-gray-600">{url}</p>}
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 p-8">
      <div className="max-w-3xl mx-auto bg-white rounded-lg shadow-xl p-8">{children}</div>
    </main>
  );
}
