// Train → Puzzles → Puzzle rush: as many puzzles as you can in 3 or 5 minutes,
// or without a clock (survival); the third mistake ends the run.
//
// The server keeps the run (server/src/chess/rush.ts): it judges the moves,
// picks the next puzzle and says how much time is left. This page only plays
// the current puzzle and counts the clock down to a fixed moment, so a hidden
// tab, a sleeping phone or a reload can't stop the clock or lose the run.

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Check, Flag, Flame, Play, RotateCcw, Timer, Trophy, WifiOff, X } from 'lucide-react';
import { api } from '../api';
import { useIsKid } from '../learn/kid';
import { isRightMove, playerOf, positionAt, sanAt, type TacticsPuzzle } from '../lib/tactics';
import { inferMoveFlagsFromSan, playSound, soundForMove } from '../lib/sounds';
import { cn, fmtClock } from '../lib/utils';
import BoardLayout from './BoardLayout';
import ChessBoard from './ChessBoard';
import MiniBoard from './MiniBoard';
import { Puzzle } from './TacticsPuzzles';

const MODES = ['3min', '5min', 'survival'] as const;
type Mode = (typeof MODES)[number];
const MAX_MISTAKES = 3;
const MAX_POINTS = 5;

interface Tally { score: number; solved: number; mistakes: number; streak: number; best_streak: number }
interface Run extends Tally { id: number; mode: Mode; answers: boolean[]; time_left_ms: number | null; puzzle: TacticsPuzzle }
interface Result extends Tally {
  id: number;
  mode: Mode;
  ended_by: 'mistakes' | 'time' | 'stopped' | 'complete';
  best: number;
  new_best: boolean;
  rating: number;
  rating_change: number | null;
  review: { puzzle: TacticsPuzzle; solved: boolean }[];
}
interface ServerState { run: Run | null; last: Result | null; best: Record<Mode, number>; rating: number | null }
/** With the moment it arrived, which turns "time left" into a point in time. */
type State = ServerState & { at: number };

const RUSH_KEY = ['tactics-rush'];
const stamped = (s: ServerState): State => ({ ...s, at: Date.now() });
const sleep = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

/** A reply that takes longer than this counts as lost. */
const REPLY_MS = 10_000;
/** Once the time is over: how often to try to end the run without a connection. */
const AGAIN_MS = 2000;

/** The reply with the moment it arrived, not the moment it is shown. */
function request(path: string, body: unknown): Promise<State> {
  return new Promise((resolve, reject) => {
    const id = window.setTimeout(() => reject(new Error('no reply')), REPLY_MS);
    api.post<ServerState>(`/api/tactics/rush/${path}`, body)
      .then((s) => resolve(stamped(s)), reject)
      .finally(() => window.clearTimeout(id));
  });
}

/** How long the board stays after an answer; a miss shows the right move. */
const RIGHT_MS = 350;
const WRONG_MS = 1100;

export default function PuzzleRush({ onLeave }: { onLeave: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const kid = useIsKid();
  // Children start without a clock; one tap away for everyone else.
  const [mode, setMode] = useState<Mode>(kid ? 'survival' : '3min');
  // What is on the screen while no run is going: the start, or a result.
  const [showResult, setShowResult] = useState(false);
  const [reviewing, setReviewing] = useState<number | null>(null);
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const [starting, setStarting] = useState(false);
  const busy = useRef(false);

  const { data: state, isError, refetch } = useQuery({
    queryKey: RUSH_KEY,
    queryFn: async () => stamped(await api.get<ServerState>('/api/tactics/rush')),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const run = state?.run ?? null;

  /** Send something and go on from the state that comes back. When that
   *  fails, the same request waits behind a "try again" button: sending an
   *  answer twice is safe, the server counts a puzzle once. */
  const send = useCallback(async (path: string, body: { run?: number; [key: string]: unknown }, pause = 0) => {
    if (busy.current) return;
    busy.current = true;
    try {
      const [next] = await Promise.all([request(path, body), sleep(pause)]);
      // Before the next puzzle is up: its clock may already have to end the run.
      busy.current = false;
      setRetry(null);
      if (!next.run) {
        playSound('game_end');
        // A run without a single answer has no result; `last` is an older one.
        setShowResult(next.last?.id === body.run);
      }
      qc.setQueryData<State>(RUSH_KEY, next);
    } catch {
      busy.current = false;
      setRetry(() => () => void send(path, body));
    }
  }, [qc]);

  // Back from another tab or from sleep: ask the server where the run stands,
  // in case it went on or ended on another device.
  const runId = run?.id ?? null;
  useEffect(() => {
    if (runId === null) return;
    const onVisible = async () => {
      if (document.visibilityState !== 'visible' || busy.current) return;
      try {
        const next = stamped(await api.get<ServerState>('/api/tactics/rush'));
        if (busy.current) return;
        if (!next.run) setShowResult(next.last?.id === runId);
        qc.setQueryData<State>(RUSH_KEY, next);
      } catch { /* the clock here goes on by itself */ }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [runId, qc]);

  async function start(next: Mode) {
    setStarting(true);
    setMode(next);
    setReviewing(null);
    playSound('game_start');
    await send('start', { mode: next });
    setStarting(false);
  }

  const lost = retry && <LostConnection onRetry={retry} />;

  if (!state) {
    return (
      <div className="card p-10 text-center text-sm text-chesscom-500">
        {isError ? (
          <button onClick={() => void refetch()} className="btn-secondary text-sm"><RotateCcw className="h-4 w-4" /> {t('train.rush.retry')}</button>
        ) : t('common.loading')}
      </div>
    );
  }

  if (run) {
    return (
      <Running
        key={`${run.id}:${run.puzzle.id}`}
        run={run}
        deadline={run.time_left_ms === null ? null : state.at + run.time_left_ms}
        notice={lost}
        onAnswer={(moves, solved) => void send('answer', { run: run.id, puzzle: run.puzzle.id, moves }, solved ? RIGHT_MS : WRONG_MS)}
        onStop={() => void send('stop', { run: run.id })}
        // An answer that got lost goes first: it may still count.
        onZero={retry ?? (() => void send('stop', { run: run.id }))}
      />
    );
  }

  const result = state.last;
  if (result && reviewing !== null && result.review[reviewing]) {
    const total = result.review.length;
    const isLast = reviewing + 1 >= total;
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <button onClick={() => setReviewing(null)} className="btn-ghost text-sm"><ArrowLeft className="h-4 w-4" /> {t('train.rush.backToResult')}</button>
          <span className="text-xs text-chesscom-500">{t('train.rush.position', { n: reviewing + 1, total })}</span>
        </div>
        <Puzzle
          key={`${result.id}-${reviewing}`}
          puzzle={result.review[reviewing]!.puzzle}
          stats={null}
          practice={{ nextLabel: isLast ? t('train.rush.backToResult') : t('train.puzzles.next') }}
          onNext={() => setReviewing(isLast ? null : reviewing + 1)}
        />
      </div>
    );
  }

  if (result && showResult) {
    return (
      <>
        {lost}
        <ResultCard
          result={result}
          starting={starting}
          onAgain={() => void start(result.mode)}
          onChange={() => { setMode(result.mode); setShowResult(false); }}
          onReview={setReviewing}
        />
      </>
    );
  }

  return (
    <div className="mx-auto max-w-xl space-y-3">
      <button onClick={onLeave} className="btn-ghost text-sm"><ArrowLeft className="h-4 w-4" /> {t('train.rush.backToPuzzles')}</button>
      {lost}
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); void start(mode); }} className="card space-y-4 p-5 sm:p-6">
        <div>
          <h2 className="flex items-center gap-2 text-xl font-bold"><Timer className="h-6 w-6 text-gold-600" /> {t('train.rush.title')}</h2>
          <p className="mt-1 text-sm text-chesscom-600 dark:text-chesscom-300">{t('train.rush.intro')}</p>
          {state.rating !== null && <p className="mt-2 text-sm font-semibold">{t('train.rush.rating', { rating: state.rating })}</p>}
        </div>
        <fieldset>
          <legend className="sr-only">{t('train.rush.mode')}</legend>
          <div className="grid grid-cols-3 gap-2">
            {MODES.map((m) => (
              <label
                key={m}
                className={cn(
                  'flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 px-1 py-3 text-center transition-colors focus-within:ring-2 focus-within:ring-gold-500/60',
                  mode === m
                    ? 'border-board-dark bg-board-dark/10'
                    : 'border-chesscom-200 hover:bg-chesscom-100 dark:border-chesscom-700 dark:hover:bg-chesscom-700/40',
                )}
              >
                <input type="radio" name="rush-mode" value={m} checked={mode === m} onChange={() => setMode(m)} className="sr-only" />
                <span className="text-sm font-semibold">{t(`train.rush.modes.${m}`)}</span>
                <span className="text-xs text-chesscom-500 dark:text-chesscom-300">{t('train.rush.best', { score: state.best[m] || '–' })}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <button type="submit" disabled={starting} className="btn-primary w-full text-base"><Play className="h-4 w-4" /> {t('train.rush.start')}</button>
        <p className="text-xs leading-relaxed text-chesscom-500 dark:text-chesscom-300">{t('train.rush.rules')} {t('train.rush.notRated')}</p>
      </form>
      {result && (
        <button onClick={() => setShowResult(true)} className="btn-secondary w-full text-sm"><RotateCcw className="h-4 w-4" /> {t('train.rush.last')}</button>
      )}
    </div>
  );
}

function LostConnection({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="alert" className="card flex flex-wrap items-center justify-between gap-2 border-move-mistake bg-move-mistake/5 p-3 text-sm">
      <span className="flex items-center gap-1.5"><WifiOff className="h-4 w-4 shrink-0 text-move-mistake" /> {t('train.rush.lost')}</span>
      <button onClick={onRetry} className="btn-secondary text-sm"><RotateCcw className="h-4 w-4" /> {t('train.rush.retry')}</button>
    </div>
  );
}

/** One puzzle of the run. Mounted anew for every puzzle. */
function Running({ run, deadline, notice, onAnswer, onStop, onZero }: {
  run: Run;
  deadline: number | null;
  notice: ReactNode;
  onAnswer: (moves: string[], solved: boolean) => void;
  onStop: () => void;
  onZero: () => void;
}) {
  const { t } = useTranslation();
  const { puzzle } = run;
  const player = playerOf(puzzle);
  const [n, setN] = useState(0);
  const [verdict, setVerdict] = useState<'right' | 'wrong' | null>(null);
  const [boardKey, setBoardKey] = useState(0);
  // The puzzle's line, but with your last move: it can be another checkmate.
  const [line, setLine] = useState(puzzle.moves);
  const pos = useMemo(() => positionAt({ ...puzzle, moves: line }, n), [puzzle, line, n]);
  const yourTurn = verdict === null && n % 2 === 1;

  // The opponent's moves; quicker than in a normal puzzle, the clock is running.
  useEffect(() => {
    if (verdict !== null || n % 2 === 1) return;
    const id = window.setTimeout(() => {
      soundForMove(inferMoveFlagsFromSan(sanAt(puzzle, n)));
      setN(n + 1);
    }, 300);
    return () => window.clearTimeout(id);
  }, [n, verdict, puzzle]);

  function onMove(uci: string) {
    if (!yourTurn) { setBoardKey((k) => k + 1); return; }
    // Your moves so far were the line's, or the puzzle would be over.
    const moves = [...puzzle.moves.slice(0, n).filter((_, i) => i % 2 === 1), uci];
    if (!isRightMove(puzzle, n, uci)) {
      setBoardKey((k) => k + 1);
      setVerdict('wrong');
      onAnswer(moves, false);
      return;
    }
    soundForMove(inferMoveFlagsFromSan(sanAt(puzzle, n)));
    if (n + 1 < puzzle.moves.length) { setN(n + 1); return; }
    setLine([...puzzle.moves.slice(0, n), uci]);
    setN(n + 1);
    setVerdict('right');
    onAnswer(moves, true);
  }

  const answer = puzzle.moves[n];
  const arrows = verdict === 'wrong' && answer ? [{ orig: answer.slice(0, 2), dest: answer.slice(2, 4), brush: 'green' }] : [];
  const points = Math.min(run.streak + 1, MAX_POINTS);
  // While the answer is on its way the panel already shows what it changes.
  const shown = verdict === null ? run : verdict === 'right'
    ? { ...run, score: run.score + points, streak: run.streak + 1, answers: [...run.answers, true] }
    : { ...run, mistakes: run.mistakes + 1, streak: 0, answers: [...run.answers, false] };

  return (
    <BoardLayout
      board={(
        <ChessBoard
          fen={pos.fen}
          orientation={player}
          turnColor={pos.turn}
          movable={yourTurn}
          onMove={onMove}
          lastMove={pos.lastMove as never}
          arrows={arrows as never}
          resetKey={boardKey}
        />
      )}
    >
      {notice}
      <div className="card p-4" data-testid="rush-panel">
        <div className="grid grid-cols-3 items-start gap-2 text-center">
          <Figure label={t('train.rush.time')}>
            {deadline === null ? <span aria-label={t('train.rush.noClock')}>∞</span> : <Clock deadline={deadline} onZero={onZero} />}
          </Figure>
          <Figure label={t('train.rush.score')}><span data-testid="rush-score">{shown.score}</span></Figure>
          <Figure label={t('train.rush.mistakes')}>
            <span role="img" aria-label={`${shown.mistakes} / ${MAX_MISTAKES}`} className="flex h-9 items-center justify-center gap-1">
              {Array.from({ length: MAX_MISTAKES }, (_, i) => (
                <X key={i} strokeWidth={3} className={cn('h-5 w-5', i < shown.mistakes ? 'text-move-mistake' : 'text-chesscom-300 dark:text-chesscom-500')} />
              ))}
            </span>
          </Figure>
        </div>
        <div
          role="status"
          className={cn(
            'mt-3 flex min-h-[2.75rem] items-center gap-1.5 rounded-md px-3 py-2 text-sm font-semibold',
            verdict === 'right' ? 'bg-board-dark/15' : verdict === 'wrong' ? 'bg-move-mistake/15' : 'bg-chesscom-100 dark:bg-chesscom-900/50',
          )}
        >
          {verdict === 'right' && <Check className="h-4 w-4 shrink-0 text-board-dark" />}
          {verdict === 'wrong' && <X className="h-4 w-4 shrink-0 text-move-mistake" />}
          <span>
            {verdict === 'right' ? t('train.rush.right', { points })
              // Isolated, so "Qxf7+" keeps its order in a right-to-left sentence.
              : verdict === 'wrong' ? t('train.rush.wrong', { move: `\u2068${sanAt(puzzle, n)}\u2069` })
                : player === 'white' ? t('train.puzzles.findWhite') : t('train.puzzles.findBlack')}
          </span>
        </div>
        <div className="mt-3 flex items-center justify-between gap-2 text-xs text-chesscom-500 dark:text-chesscom-300">
          <span className="flex items-center gap-1"><Flame className={cn('h-4 w-4', shown.streak > 0 ? 'text-gold-600' : 'text-chesscom-300 dark:text-chesscom-500')} /> {t('train.rush.streak', { n: shown.streak })}</span>
          <span>{t('train.rush.nextWorth', { points: Math.min(shown.streak + 1, MAX_POINTS) })}</span>
        </div>
        {shown.answers.length > 0 && (
          <div className="mt-3 hidden flex-wrap gap-1 lg:flex" aria-hidden>
            {shown.answers.map((solved, i) => solved
              ? <Check key={i} strokeWidth={3} className="h-4 w-4 text-board-dark" />
              : <X key={i} strokeWidth={3} className="h-4 w-4 text-move-mistake" />)}
          </div>
        )}
      </div>
      <button onClick={onStop} className="btn-secondary w-full text-sm"><Flag className="h-4 w-4" /> {t('train.rush.stop')}</button>
    </BoardLayout>
  );
}

function Figure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="truncate text-[11px] uppercase tracking-wide text-chesscom-500 dark:text-chesscom-300">{label}</div>
      <div className="font-mono text-3xl font-bold leading-9 tabular-nums text-chesscom-900 dark:text-white">{children}</div>
    </div>
  );
}

/** Counts down to a moment rather than counting ticks: browsers slow timers
 *  down in hidden tabs and stop them while the device sleeps. `onZero` is
 *  called until this clock is gone, because one call can come to nothing: a
 *  request may be on its way, or the connection lost. */
function Clock({ deadline, onZero }: { deadline: number; onZero: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  const zero = useRef(onZero);
  zero.current = onZero;
  const over = now >= deadline;
  useEffect(() => {
    if (over) zero.current();
    const id = window.setInterval(() => (over ? zero.current() : setNow(Date.now())), over ? AGAIN_MS : 200);
    return () => window.clearInterval(id);
  }, [over, deadline]);
  const left = Math.max(0, Math.ceil((deadline - now) / 1000));
  return <span role="timer" className={left <= 10 ? 'text-move-mistake' : undefined}>{fmtClock(left * 1000)}</span>;
}

function ResultCard({ result, starting, onAgain, onChange, onReview }: {
  result: Result;
  starting: boolean;
  onAgain: () => void;
  onChange: () => void;
  onReview: (index: number) => void;
}) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement | null>(null);
  const tiles = useMemo(() => result.review.map((r) => ({ ...r, fen: positionAt(r.puzzle, 1).fen, side: playerOf(r.puzzle) })), [result]);
  // The board that had the focus is gone; start reading at the result.
  useEffect(() => { heading.current?.focus(); }, []);
  return (
    <div className="mx-auto max-w-3xl space-y-3">
      <div className="card p-5 text-center sm:p-6">
        <div className="text-xs text-chesscom-500 dark:text-chesscom-300">{t('train.rush.title')} · {t(`train.rush.modes.${result.mode}`)}</div>
        <h2 ref={heading} tabIndex={-1} className="mt-1 text-lg font-bold outline-none">{t(`train.rush.ended.${result.ended_by}`)}</h2>
        <div className="mt-2 font-mono text-6xl font-bold tabular-nums" data-testid="rush-result">{result.score}</div>
        <div className="text-xs uppercase tracking-wide text-chesscom-500 dark:text-chesscom-300">{t('train.rush.score')}</div>
        <div className="mt-2 text-sm">
          {result.new_best ? (
            <span className="inline-flex items-center gap-1.5 font-semibold text-gold-700 dark:text-gold-300"><Trophy className="h-4 w-4" /> {t('train.rush.newBest')}</span>
          ) : t('train.rush.best', { score: result.best || '–' })}
        </div>
        <div className="mt-1 text-sm" data-testid="rush-rating">
          {t('train.rush.rating', { rating: result.rating })}
          {/* Isolated, so the sign stays in front in a right-to-left sentence. */}
          {!!result.rating_change && ` (\u2066${result.rating_change > 0 ? '+' : '−'}${Math.abs(result.rating_change)}\u2069)`}
        </div>
        <div className="mx-auto mt-4 grid max-w-sm grid-cols-3 gap-2">
          <Figure label={t('train.rush.solved')}>{result.solved}</Figure>
          <Figure label={t('train.rush.mistakes')}>{result.mistakes}</Figure>
          <Figure label={t('train.rush.bestStreak')}>{result.best_streak}</Figure>
        </div>
        <div className="mt-5 flex flex-col justify-center gap-3 sm:flex-row">
          <button onClick={onAgain} disabled={starting} className="btn-primary"><RotateCcw className="h-4 w-4" /> {t('train.rush.again')}</button>
          <button onClick={onChange} className="btn-secondary">{t('train.rush.change')}</button>
        </div>
      </div>
      {tiles.length > 0 && (
        <section className="card p-4">
          <h3 className="text-sm font-semibold">{t('train.rush.review')}</h3>
          <ul className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-5">
            {tiles.map((tile, i) => (
              <li key={tile.puzzle.id}>
                <button
                  onClick={() => onReview(i)}
                  aria-label={t(tile.solved ? 'train.rush.tileSolved' : 'train.rush.tileMissed', { n: i + 1 })}
                  className={cn('relative block w-full overflow-hidden rounded-md border-2 transition-transform hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-gold-500', tile.solved ? 'border-transparent' : 'border-move-mistake')}
                >
                  {/* No room for coordinates here, which Pixel's boards leave a margin for. */}
                  <MiniBoard fen={tile.fen} orientation={tile.side} className="!m-0" />
                  <span className={cn('absolute end-1 top-1 z-10 flex h-5 w-5 items-center justify-center rounded-full text-white shadow', tile.solved ? 'bg-green-600' : 'bg-move-mistake')}>
                    {tile.solved ? <Check strokeWidth={3} className="h-3.5 w-3.5" /> : <X strokeWidth={3} className="h-3.5 w-3.5" />}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
