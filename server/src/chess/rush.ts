// Puzzle rush (Train → Puzzles → Puzzle rush): puzzles from the same set as
// chess/tactics.ts, one after the other, until the clock runs out or the third
// mistake. It starts below your rush rating and every solved puzzle makes the
// next one harder.
//
// A solve is worth as many points as the streak it extends, up to MAX_POINTS,
// and a mistake starts the streak over: guessing quickly doesn't pay.
//
// The rush rating comes from the answers of your earlier runs, beginning at your
// puzzle rating, so rushes adapt to you even if you never solve other puzzles.
//
// Every answer is a row in tactics_attempts, as mode 'rush'. A run reads your
// puzzle rating but never changes it, and stays out of the tried puzzles and
// the puzzle of the day. The rating is about one puzzle with all the time you
// want; under a clock you miss what you would otherwise see, and one run would
// use up dozens of puzzles the Puzzles tab gives you only once.
//
// The server keeps the run: which puzzle is up, when the time is over, and
// whether the moves were right. So a reload or a sleeping phone changes
// nothing, and a result can't be more than what was played.

import { Chess } from 'chess.js';
import { db } from '../db.js';
import { PROVISIONAL_RD_THRESHOLD, updateGlicko } from './glicko.js';
import { PUZZLE_RD, allPuzzles, puzzleById, ratingOf, type TacticsPuzzle } from './tactics.js';

export const RUSH_MODES = ['3min', '5min', 'survival'] as const;
export type RushMode = (typeof RUSH_MODES)[number];

const MODE_MS: Record<RushMode, number | null> = { '3min': 180_000, '5min': 300_000, survival: null };
export const MAX_MISTAKES = 3;
export const MAX_POINTS = 5;
/** An answer given in the last moment may still be on its way. */
export const GRACE_MS = 1500;

/** What ended a run: the third mistake, the clock, you, or no puzzles left. */
export type RushEnd = 'mistakes' | 'time' | 'stopped' | 'complete';

/** One answered puzzle of a run. */
interface Answer { id: string; solved: boolean }

interface RunRow {
  id: number;
  user_id: number;
  mode: RushMode;
  ends_at: number | null;
  finished_at: number | null;
  ended_by: RushEnd | null;
  puzzle_id: string;
  score: number;
}

export interface Tally { score: number; solved: number; mistakes: number; streak: number; best_streak: number }

/** The points and streaks of a run, from its answers in order. */
export function tally(answers: readonly boolean[]): Tally {
  const out: Tally = { score: 0, solved: 0, mistakes: 0, streak: 0, best_streak: 0 };
  for (const solved of answers) {
    if (solved) {
      out.solved++;
      out.streak++;
      out.best_streak = Math.max(out.best_streak, out.streak);
      out.score += Math.min(out.streak, MAX_POINTS);
    } else {
      out.mistakes++;
      out.streak = 0;
    }
  }
  return out;
}

/** How far below your rush rating a run starts, and further below while that is
 *  only a guess (no run yet and hardly any other puzzles). */
const START_BELOW = 300;
const START_BELOW_NEW = 500;
/** What a solve adds. From the third in a row on it is more, and a mistake
 *  takes some back, so a run soon finds how hard it should be today. */
const STEP = 50;
const STREAK_STEP = 100;
const STREAK_FROM = 3;
const MISTAKE_STEP = 100;
/** The set has puzzles from 400 to 2600. A run starts no higher than
 *  HIGHEST_START, so that it gets harder for the strongest players too. */
const EASIEST = 450;
const HIGHEST_START = 2000;
const HARDEST = 2550;

/** How many of your latest rush answers the rush rating looks at. */
const RATED_ANSWERS = 200;
/** It stays open to change: a well-known puzzle rating says less about playing
 *  against a clock, and after many runs a better week should still show. */
const FIRST_RD = 150;
const LAST_RD = 60;

/** Your rush rating: every rush answer counts as a game against its puzzle, as
 *  on the Puzzles tab. Worked out from the answers each time, so there is no
 *  second number to keep in step. With `before`, only runs older than that one.
 *  `known` is false while there is nothing to go by but the default. */
export function rushRating(userId: number, before = Number.MAX_SAFE_INTEGER, now = Date.now()): { rating: number; known: boolean; runs: boolean } {
  const puzzles = ratingOf(userId, now);
  const answers = (db.prepare(`SELECT puzzle_id, solved FROM tactics_attempts WHERE mode = 'rush' AND user_id = ? AND run_id < ? ORDER BY id DESC LIMIT ?`)
    .all(userId, before, RATED_ANSWERS) as { puzzle_id: string; solved: number }[]).reverse();
  let { rating } = puzzles;
  let rd = Math.max(puzzles.rd, FIRST_RD);
  for (const a of answers) {
    const puzzle = puzzleById(a.puzzle_id);
    if (!puzzle) continue;
    const next = updateGlicko({ playerR: rating, playerRd: rd, opponentR: puzzle.rating, opponentRd: PUZZLE_RD, score: a.solved ? 1 : 0 });
    rating = next.newR;
    rd = Math.max(next.newRd, LAST_RD);
  }
  return { rating, known: answers.length > 0 || puzzles.rd <= PROVISIONAL_RD_THRESHOLD, runs: answers.length > 0 };
}

/** How hard the next puzzle should be, after these answers of the run. */
export function targetRating(player: { rating: number; known: boolean }, answers: readonly boolean[]): number {
  let target = Math.min(Math.max(player.rating - (player.known ? START_BELOW : START_BELOW_NEW), EASIEST), HIGHEST_START);
  let streak = 0;
  for (const solved of answers) {
    streak = solved ? streak + 1 : 0;
    target += solved ? (streak >= STREAK_FROM ? STREAK_STEP : STEP) : -MISTAKE_STEP;
    target = Math.min(Math.max(target, EASIEST), HARDEST);
  }
  return target;
}

/** The next puzzle of a run: a random one close to the target, never one the
 *  run already had. Null when the whole set is used up. */
export function pickRushPuzzle(target: number, used: ReadonlySet<string>, rng = Math.random): TacticsPuzzle | null {
  const pool = allPuzzles().filter((p) => !used.has(p.id));
  if (pool.length === 0) return null;
  for (let window = 50; ; window *= 2) {
    const near = pool.filter((p) => Math.abs(p.rating - target) <= window);
    if (near.length > 0) return near[Math.floor(rng() * near.length)]!;
  }
}

/** Were your moves (yours only, in order) right? Same rule as the page
 *  (web/src/lib/tactics.ts): the line's moves, or any checkmate on the last
 *  one. Null when they are right so far but the line goes on. */
export function judgeMoves(puzzle: TacticsPuzzle, moves: readonly string[]): boolean | null {
  const own = puzzle.moves.filter((_, i) => i % 2 === 1);
  for (let i = 0; i < own.length; i++) {
    const want = own[i]!;
    const uci = moves[i];
    if (uci === undefined) return null;
    if (uci === want || (want.length === 5 && want.endsWith('q') && uci === want.slice(0, 4))) continue;
    if (i < own.length - 1) return false;
    const chess = new Chess(puzzle.fen);
    try {
      for (const m of [...puzzle.moves.slice(0, -1), uci]) {
        chess.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m.slice(4, 5) || undefined });
      }
    } catch {
      return false;
    }
    return chess.isCheckmate();
  }
  return true;
}

/** The answers of a run, in the order played. */
const answersOf = (row: RunRow): Answer[] =>
  (db.prepare('SELECT puzzle_id, solved FROM tactics_attempts WHERE run_id = ? ORDER BY id').all(row.id) as { puzzle_id: string; solved: number }[])
    .map((a) => ({ id: a.puzzle_id, solved: a.solved === 1 }));

function finish(row: RunRow, by: RushEnd, now: number): void {
  const at = row.ends_at === null ? now : Math.min(now, row.ends_at);
  db.prepare('UPDATE rush_runs SET finished_at = ?, ended_by = ? WHERE id = ? AND finished_at IS NULL').run(at, by, row.id);
}

/** The run you're in, if any. One whose time ran out while nobody was looking
 *  (tab closed, phone asleep) is finished here. */
function activeRow(userId: number, now: number): RunRow | null {
  const row = db.prepare('SELECT * FROM rush_runs WHERE user_id = ? AND finished_at IS NULL').get(userId) as RunRow | undefined;
  if (!row) return null;
  if (row.ends_at !== null && now > row.ends_at + GRACE_MS) {
    finish(row, 'time', now);
    return null;
  }
  return row;
}

export interface RushRun extends Tally {
  id: number;
  mode: RushMode;
  /** Right or wrong, one per answered puzzle. */
  answers: boolean[];
  /** Null in survival. */
  time_left_ms: number | null;
  /** The puzzle to solve now. */
  puzzle: TacticsPuzzle;
}

export interface RushResult extends Tally {
  id: number;
  mode: RushMode;
  ended_by: RushEnd;
  /** Best score in this mode so far, this run included. */
  best: number;
  new_best: boolean;
  /** Your rush rating after this run, and what the run changed: null for the
   *  first one, which had nothing but a guess to start from. */
  rating: number;
  rating_change: number | null;
  /** Every answered puzzle, to look at again. */
  review: { puzzle: TacticsPuzzle; solved: boolean }[];
}

export interface RushState {
  run: RushRun | null;
  /** Your latest finished run with at least one answer. */
  last: RushResult | null;
  best: Record<RushMode, number>;
  /** Your rush rating, null before the first answer. */
  rating: number | null;
}

function runView(row: RunRow, now: number): RushRun {
  const answers = answersOf(row).map((a) => a.solved);
  return {
    id: row.id,
    mode: row.mode,
    ...tally(answers),
    answers,
    time_left_ms: row.ends_at === null ? null : Math.max(0, row.ends_at - now),
    puzzle: puzzleById(row.puzzle_id)!,
  };
}

function resultView(row: RunRow, now: number): RushResult {
  const answers = answersOf(row);
  const was = rushRating(row.user_id, row.id, now);
  const rating = Math.round(rushRating(row.user_id, row.id + 1, now).rating);
  const { before } = db.prepare('SELECT COALESCE(MAX(score), 0) AS before FROM rush_runs WHERE user_id = ? AND mode = ? AND finished_at IS NOT NULL AND id < ?')
    .get(row.user_id, row.mode, row.id) as { before: number };
  return {
    id: row.id,
    mode: row.mode,
    ended_by: row.ended_by!,
    ...tally(answers.map((a) => a.solved)),
    best: Math.max(before, row.score),
    new_best: row.score > before,
    rating,
    rating_change: was.known ? rating - Math.round(was.rating) : null,
    // An update may have dropped a puzzle from the set since.
    review: answers.flatMap((a) => {
      const puzzle = puzzleById(a.id);
      return puzzle ? [{ puzzle, solved: a.solved }] : [];
    }),
  };
}

export function rushState(userId: number, now = Date.now()): RushState {
  let row = activeRow(userId, now);
  if (row && !puzzleById(row.puzzle_id)) {
    // The set changed under a run left open: there is nothing to go on with.
    finish(row, 'stopped', now);
    row = null;
  }
  const last = db.prepare(`SELECT * FROM rush_runs WHERE user_id = ? AND finished_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM tactics_attempts WHERE run_id = rush_runs.id) ORDER BY id DESC LIMIT 1`)
    .get(userId) as RunRow | undefined;
  const best: Record<RushMode, number> = { '3min': 0, '5min': 0, survival: 0 };
  for (const b of db.prepare('SELECT mode, MAX(score) AS score FROM rush_runs WHERE user_id = ? AND finished_at IS NOT NULL GROUP BY mode')
    .all(userId) as { mode: RushMode; score: number }[]) best[b.mode] = b.score;
  const mine = rushRating(userId, row?.id, now);
  return { run: row ? runView(row, now) : null, last: last ? resultView(last, now) : null, best, rating: mine.runs ? Math.round(mine.rating) : null };
}

/** Start a run. One still open (another tab, another device) ends here, with
 *  the points it had. */
export function startRush(userId: number, mode: RushMode, now = Date.now(), rng = Math.random): RushState {
  const ms = MODE_MS[mode];
  db.transaction(() => {
    const open = activeRow(userId, now);
    if (open) finish(open, 'stopped', now);
    db.prepare('INSERT INTO rush_runs (user_id, mode, started_at, ends_at, puzzle_id) VALUES (?, ?, ?, ?, ?)')
      .run(userId, mode, now, ms === null ? null : now + ms, pickRushPuzzle(targetRating(rushRating(userId, undefined, now), []), new Set(), rng)!.id);
  })();
  return rushState(userId, now);
}

/** Your answer to the puzzle that is up. 'stale' when it isn't that one (any
 *  more): the time is over, another tab went on, or it was already counted and
 *  only the reply got lost. 'unfinished' when the line goes on. */
export function answerRush(
  userId: number, runId: number, puzzleId: string, moves: readonly string[], now = Date.now(), rng = Math.random,
): 'ok' | 'stale' | 'unfinished' {
  const row = activeRow(userId, now);
  if (!row || row.id !== runId || row.puzzle_id !== puzzleId) return 'stale';
  const puzzle = puzzleById(puzzleId);
  if (!puzzle) return 'stale';
  const solved = judgeMoves(puzzle, moves);
  if (solved === null) return 'unfinished';

  const answers = [...answersOf(row), { id: puzzleId, solved }];
  const after = tally(answers.map((a) => a.solved));
  const { rating } = ratingOf(userId, now);
  // The rush rating from before this run: what the run itself shows is in `answers`.
  const target = targetRating(rushRating(userId, row.id, now), answers.map((a) => a.solved));
  const next = after.mistakes >= MAX_MISTAKES ? null : pickRushPuzzle(target, new Set(answers.map((a) => a.id)), rng);
  db.transaction(() => {
    // The same rating before and after: a rush doesn't move it.
    db.prepare(`INSERT INTO tactics_attempts (user_id, puzzle_id, solved, rating_before, rating_after, mode, run_id) VALUES (?, ?, ?, ?, ?, 'rush', ?)`)
      .run(userId, puzzleId, solved ? 1 : 0, rating, rating, row.id);
    db.prepare('UPDATE rush_runs SET score = ?, puzzle_id = ? WHERE id = ?')
      .run(after.score, next?.id ?? puzzleId, row.id);
    if (after.mistakes >= MAX_MISTAKES) finish(row, 'mistakes', now);
    else if (!next) finish(row, 'complete', now);
    else if (row.ends_at !== null && now >= row.ends_at) finish(row, 'time', now);
  })();
  return 'ok';
}

/** End a run: you stopped it, or the page's clock reached zero. */
export function stopRush(userId: number, runId: number, now = Date.now()): void {
  const row = activeRow(userId, now);
  if (!row || row.id !== runId) return;
  // The page's clock can be a moment ahead of the server's.
  finish(row, row.ends_at !== null && now >= row.ends_at - GRACE_MS ? 'time' : 'stopped', now);
}
