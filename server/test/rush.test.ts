import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// The module under test opens the real database on import, so point it at a
// throwaway file first — here one from before puzzle rush, with a player who
// has solved puzzles, to see that opening it adds the mode and loses nothing.
const dir = mkdtempSync(join(tmpdir(), 'patzer-rush-'));
process.env.DB_PATH = join(dir, 'rush.db');
{
  const old = new Database(process.env.DB_PATH);
  old.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','user')), created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE tactics_attempts (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, puzzle_id TEXT NOT NULL,
      solved INTEGER NOT NULL CHECK(solved IN (0, 1)), rating_before REAL NOT NULL, rating_after REAL NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (user_id, puzzle_id));
    CREATE TABLE tactics_ratings (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, rating REAL NOT NULL,
      rd REAL NOT NULL, best REAL NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO users (id, username, password_hash, role) VALUES (1, 'me', 'x', 'user'), (2, 'other', 'x', 'user'), (3, 'routes', 'x', 'user');
    INSERT INTO tactics_attempts (user_id, puzzle_id, solved, rating_before, rating_after) VALUES (1, 'old', 1, 1200, 1300);
    INSERT INTO tactics_ratings (user_id, rating, rd, best) VALUES (1, 1300, 90, 1300);
  `);
  old.close();
}

type Rush = typeof import('../src/chess/rush.js');
type Tactics = typeof import('../src/chess/tactics.js');
type RushState = import('../src/chess/rush.js').RushState;
type Router = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };
let rush: Rush;
let tactics: Tactics;
let db: typeof import('../src/db.js')['db'];
let routes: Router;
let cookie = '';
let otherCookie = '';

beforeAll(async () => {
  ({ db } = await import('../src/db.js'));
  rush = await import('../src/chess/rush.js');
  tactics = await import('../src/chess/tactics.js');
  routes = (await import('../src/routes/tactics.js')).default as unknown as Router;
  const { createSession, SESSION_COOKIE_NAME } = await import('../src/auth/sessions.js');
  for (const id of [2, 3]) db.prepare(`INSERT INTO profiles (user_id, display_name) VALUES (?, 'x')`).run(id);
  cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(createSession(3))}`;
  otherCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(createSession(2))}`;
});

afterAll(() => {
  try { db.close(); } catch { /* ignore */ }
  rmSync(dir, { recursive: true, force: true });
});

const T0 = 1_800_000_000_000;
const rightMoves = (p: { moves: string[] }) => p.moves.filter((_, i) => i % 2 === 1);
const WRONG = ['a1a1'];

/** Answer the puzzle that is up. */
function answer(userId: number, right: boolean, now: number) {
  const run = rush.rushState(userId, now).run!;
  const result = rush.answerRush(userId, run.id, run.puzzle.id, right ? rightMoves(run.puzzle) : WRONG, now);
  return { result, puzzle: run.puzzle, state: rush.rushState(userId, now) };
}

describe('points', () => {
  it('pays more for every solve in a row, up to five, and starts over after a mistake', () => {
    expect(rush.tally([])).toEqual({ score: 0, solved: 0, mistakes: 0, streak: 0, best_streak: 0 });
    expect(rush.tally([true, true, true]).score).toBe(1 + 2 + 3);
    expect(rush.tally(Array(7).fill(true)).score).toBe(1 + 2 + 3 + 4 + 5 + 5 + 5);
    expect(rush.tally([true, true, true, false, true, true])).toEqual({ score: 6 + 3, solved: 5, mistakes: 1, streak: 2, best_streak: 3 });
  });
});

describe('the next puzzle', () => {
  const known = (rating: number) => ({ rating, known: true });
  const solves = (n: number) => Array<boolean>(n).fill(true);

  it('starts below your rush rating, further below while that is a guess, but within the set', () => {
    expect(rush.targetRating(known(1200), [])).toBe(900);
    expect(rush.targetRating({ rating: 1200, known: false }, [])).toBe(700);
    expect(rush.targetRating(known(300), [])).toBe(450);
    expect(rush.targetRating(known(2900), [])).toBe(2000);
    expect(rush.targetRating(known(2900), solves(40))).toBe(2550);
  });

  it('climbs faster from the third solve in a row, and steps back after a mistake', () => {
    const after = (...answers: boolean[]) => rush.targetRating(known(1200), answers);
    expect([after(true), after(true, true), after(true, true, true), after(true, true, true, true)]).toEqual([950, 1000, 1100, 1200]);
    expect(after(true, true, true, false)).toBe(1000);
    expect(after(true, true, true, false, true)).toBe(1050);
    // Never below the easiest, and the way back up starts from there.
    expect(rush.targetRating(known(500), [false, false, true])).toBe(500);
  });

  it.each([500, 1200, 2700])('gets harder with every solve, up to the hardest (rating %i)', (rating) => {
    const target = (solved: number) => rush.targetRating(known(rating), solves(solved));
    const at = (solved: number, r: number) => rush.pickRushPuzzle(target(solved), new Set(), () => r)!.rating;
    for (const r of [0, 0.5, 0.999]) {
      for (const solved of [0, 5, 10, 20, 40]) {
        expect(Math.abs(at(solved, r) - target(solved))).toBeLessThanOrEqual(50);
      }
      expect(at(500, r)).toBeGreaterThanOrEqual(2500);
    }
    for (let solved = 0; solved < 5; solved++) expect(target(solved + 1)).toBeGreaterThan(target(solved));
  });

  it('never repeats one, looks further away when the near ones are used up, and stops when all are', () => {
    const all = tactics.allPuzzles();
    const easy = all.filter((p) => p.rating < 700).map((p) => p.id);
    expect(rush.pickRushPuzzle(450, new Set(easy))!.rating).toBeGreaterThanOrEqual(700);
    expect(rush.pickRushPuzzle(450, new Set(all.slice(1).map((p) => p.id)))!.id).toBe(all[0]!.id);
    expect(rush.pickRushPuzzle(450, new Set(all.map((p) => p.id)))).toBeNull();
  });
});

describe('judging moves', () => {
  // Lichess puzzle saPhZ: Re7, Rd8+ Re8, Rxe8#.
  const two = { id: 'saPhZ', fen: '4r1k1/4Bppp/4p3/1n6/4nP2/8/1PP3PP/3R1RK1 b - - 0 24', moves: ['e8e7', 'd1d8', 'e7e8', 'd8e8'], rating: 400, themes: [] };
  // White mates with Qa8# in the line, and with Rb8 just as well.
  const mates = { id: 'x', fen: '6k1/5ppp/7r/8/8/8/Q4PPP/1R4K1 b - - 0 1', moves: ['h6h5', 'a2a8'], rating: 400, themes: [] };

  it('wants the whole line', () => {
    expect(rush.judgeMoves(two, ['d1d8', 'd8e8'])).toBe(true);
    expect(rush.judgeMoves(two, ['d1d8'])).toBeNull();
    expect(rush.judgeMoves(two, ['f1f2'])).toBe(false);
    expect(rush.judgeMoves(two, ['d1d8', 'd8d1'])).toBe(false);
  });

  it('takes any checkmate as the last move, and nothing illegal', () => {
    expect(rush.judgeMoves(mates, ['a2a8'])).toBe(true);
    expect(rush.judgeMoves(mates, ['b1b8'])).toBe(true);
    expect(rush.judgeMoves(mates, ['a2a7'])).toBe(false);
    expect(rush.judgeMoves(mates, ['a2h8'])).toBe(false);
  });
});

describe('a run', () => {
  it('keeps what an existing install had, and is stored with its mode', () => {
    rush.startRush(1, 'survival', T0);
    const { id } = rush.rushState(1, T0).run!;
    const seen = [true, true, false, true].map((right) => answer(1, right, T0).puzzle.id);
    rush.stopRush(1, id, T0);
    expect(db.prepare('SELECT puzzle_id, solved, mode, run_id, rating_after FROM tactics_attempts WHERE user_id = 1 ORDER BY id').all()).toEqual([
      { puzzle_id: 'old', solved: 1, mode: 'puzzle', run_id: null, rating_after: 1300 },
      ...seen.map((puzzle_id, i) => ({ puzzle_id, solved: i === 2 ? 0 : 1, mode: 'rush', run_id: id, rating_after: expect.closeTo(1300) as number })),
    ]);
    expect(tactics.statsOf(1)).toMatchObject({ rating: 1300, played: 1, solved: 1 });
    expect(rush.rushState(1, T0).best).toEqual({ '3min': 0, '5min': 0, survival: 4 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('ends with the third mistake and shows every puzzle, each once', () => {
    rush.startRush(1, '3min', T0);
    const seen: string[] = [];
    let last!: ReturnType<typeof answer>;
    for (const right of [true, false, true, true, false, false]) {
      last = answer(1, right, T0 + 1000);
      seen.push(last.puzzle.id);
    }
    expect(last.state.run).toBeNull();
    expect(last.state.last).toMatchObject({ mode: '3min', ended_by: 'mistakes', score: 1 + 1 + 2, solved: 3, mistakes: 3, best_streak: 2, best: 4, new_best: true });
    expect(last.state.last!.review.map((r) => [r.puzzle.id, r.solved])).toEqual(seen.map((id, i) => [id, [true, false, true, true, false, false][i]]));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('runs on the server\'s clock, also while nobody is looking', () => {
    const { run } = rush.startRush(1, '5min', T0);
    expect(run!.time_left_ms).toBe(300_000);
    answer(1, true, T0 + 10_000);
    expect(rush.rushState(1, T0 + 290_000).run!.time_left_ms).toBe(10_000);
    // The phone slept through the end.
    const state = rush.rushState(1, T0 + 3_600_000);
    expect(state.run).toBeNull();
    expect(state.last).toMatchObject({ mode: '5min', ended_by: 'time', score: 1 });
  });

  it('counts an answer that was on its way at the end, and none after that', () => {
    rush.startRush(1, '3min', T0);
    const late = answer(1, true, T0 + 180_000 + 500);
    expect(late.result).toBe('ok');
    expect(late.state.run).toBeNull();
    expect(late.state.last).toMatchObject({ ended_by: 'time', score: 1 });

    const { run } = rush.startRush(1, '3min', T0);
    expect(rush.answerRush(1, run!.id, run!.puzzle.id, rightMoves(run!.puzzle), T0 + 180_000 + rush.GRACE_MS + 1)).toBe('stale');
    // Nothing was answered in that run, so the one before is still the last.
    expect(rush.rushState(1, T0 + 200_000).last!.id).toBe(late.state.last!.id);
  });

  it('counts each puzzle once, however often the answer arrives', () => {
    const { run } = rush.startRush(1, 'survival', T0);
    const send = () => rush.answerRush(1, run!.id, run!.puzzle.id, rightMoves(run!.puzzle), T0);
    expect([send(), send()]).toEqual(['ok', 'stale']);
    expect(rush.rushState(1, T0).run).toMatchObject({ solved: 1, answers: [true] });
    expect(rush.rushState(1, T0 + 86_400_000).run!.time_left_ms).toBeNull(); // no clock, still open
  });

  it('is one at a time: a new one ends the open one with its points', () => {
    rush.startRush(2, 'survival', T0);
    answer(2, true, T0);
    const before = rush.rushState(2, T0).run!;
    const { run, last } = rush.startRush(2, '3min', T0);
    expect(run!.id).not.toBe(before.id);
    expect(last).toMatchObject({ id: before.id, ended_by: 'stopped', score: 1 });
    // The other tab still has the old puzzle on its board.
    expect(rush.answerRush(2, before.id, before.puzzle.id, WRONG, T0)).toBe('stale');
  });

  it('keeps a best per mode, and says so only when it is beaten', () => {
    const play = (solves: number) => {
      rush.startRush(2, '5min', T0);
      for (let i = 0; i < solves; i++) answer(2, true, T0);
      rush.stopRush(2, rush.rushState(2, T0).run!.id, T0);
      return rush.rushState(2, T0);
    };
    expect(play(2).last).toMatchObject({ score: 3, best: 3, new_best: true });
    expect(play(2).last).toMatchObject({ score: 3, best: 3, new_best: false });
    expect(play(1).last).toMatchObject({ score: 1, best: 3, new_best: false });
    expect(play(3)).toMatchObject({ last: { best: 6, new_best: true }, best: { '5min': 6, survival: 1 } });
  });

  it('calls it "time" when the page\'s clock is a moment ahead', () => {
    const { run } = rush.startRush(2, '3min', T0);
    answer(2, true, T0);
    rush.stopRush(2, run!.id, T0 + 179_800);
    expect(rush.rushState(2, T0 + 179_800).last!.ended_by).toBe('time');
  });
});

describe('next to the other puzzles', () => {
  const DAY = '2030-05-05';
  const rated = (user: number) => db.prepare('SELECT * FROM tactics_ratings WHERE user_id = ?').get(user);
  const addUser = (id: number, rating: number) => {
    db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', 'user')`).run(id, `u${id}`);
    db.prepare('INSERT INTO tactics_ratings (user_id, rating, rd, best) VALUES (?, ?, 60, ?)').run(id, rating, rating);
  };
  /** Everything the Puzzles tab, the Home card and the profile read. */
  const seenElsewhere = (user: number) => ({
    stats: tactics.statsOf(user),
    next: tactics.nextPuzzle(user, null, () => 0.5)!.id,
    daily: tactics.dailyPuzzle(user, DAY)!.id,
    done: tactics.dailyDone(user, DAY),
    streak: tactics.dailyStreak(user, DAY),
    rating: rated(user),
  });

  it('picks from your puzzle rating when there was no run yet', () => {
    addUser(10, 1000);
    addUser(11, 1800);
    for (const [user, start] of [[10, 700], [11, 1500]] as const) {
      const first = rush.startRush(user, 'survival', Date.now()).run!.puzzle.rating;
      expect(Math.abs(first - start)).toBeLessThanOrEqual(50);
      for (let i = 0; i < 4; i++) answer(user, true, Date.now());
      expect(Math.abs(rush.rushState(user).run!.puzzle.rating - (start + 300))).toBeLessThanOrEqual(50);
    }
  });

  it('adapts to your earlier runs, up and down, without any other puzzle', () => {
    const now = Date.now();
    /** A run by someone who solves every puzzle up to this rating and no other. */
    const play = (user: number, strength: number) => {
      const first = rush.startRush(user, 'survival', now).run!.puzzle.rating;
      for (let run; (run = rush.rushState(user, now).run);) answer(user, run.puzzle.rating <= strength, now);
      return { first, last: rush.rushState(user, now).last! };
    };
    for (const [id, strength] of [[15, 1900], [16, 500]] as const) {
      db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', 'user')`).run(id, `u${id}`);
      expect(rush.rushState(id, now).rating).toBeNull();
      const runs = Array.from({ length: 5 }, () => play(id, strength));
      // Nobody knows you yet: the same start for everyone, and no change to report.
      expect(Math.abs(runs[0]!.first - 700)).toBeLessThanOrEqual(50);
      expect(runs[0]!.last.rating_change).toBeNull();
      expect(runs[1]!.last.rating_change).toBe(runs[1]!.last.rating - runs[0]!.last.rating);
      const { rating } = rush.rushState(id, now);
      expect(rating).toBe(runs[4]!.last.rating);
      expect(Math.abs(rating! - strength)).toBeLessThanOrEqual(200);
      expect(Math.abs(runs[4]!.first - Math.max(450, runs[3]!.last.rating - 300))).toBeLessThanOrEqual(51);
      // The Puzzles tab knows nothing of it.
      expect(tactics.statsOf(id)).toMatchObject({ rating: 1200, played: 0 });
    }
  });

  it('does not let the run you are in move its own starting point', () => {
    addUser(17, 1200);
    const now = Date.now();
    rush.startRush(17, 'survival', now);
    for (let i = 0; i < 3; i++) answer(17, true, now);
    const { run, rating } = rush.rushState(17, now);
    expect(Math.abs(run!.puzzle.rating - 1100)).toBeLessThanOrEqual(50);
    expect(rating).toBeNull();
    rush.stopRush(17, run!.id, now);
    expect(rush.rushState(17, now).rating).toBeGreaterThan(1200);
  });

  it('leaves the rating where it was, whether a run is abandoned, stopped or played to the end', () => {
    addUser(12, 1500);
    const before = seenElsewhere(12);
    const now = Date.now();
    // Abandoned mid-way: the page is closed and the time runs out.
    rush.startRush(12, '3min', now);
    for (const right of [true, true, false]) answer(12, right, now);
    expect(seenElsewhere(12)).toEqual(before);
    expect(rush.rushState(12, now + 3_600_000).last).toMatchObject({ ended_by: 'time', solved: 2, mistakes: 1 });
    // Abandoned for another run, then stopped.
    rush.startRush(12, 'survival', now);
    answer(12, false, now);
    rush.stopRush(12, rush.startRush(12, 'survival', now).run!.id, now);
    // Played to the third mistake.
    rush.startRush(12, 'survival', now);
    for (const right of [true, false, false, false]) answer(12, right, now);
    expect(seenElsewhere(12)).toEqual(before);
  });

  it('brings a puzzle again in another run, and leaves its rated try open', () => {
    addUser(13, 1200);
    const now = Date.now();
    // The miss makes the next run start lower, so put the same puzzle up again.
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const run = rush.startRush(13, 'survival', now).run!;
      ids.push(ids[0] ?? run.puzzle.id);
      db.prepare('UPDATE rush_runs SET puzzle_id = ? WHERE id = ?').run(ids[0], run.id);
      expect(rush.answerRush(13, run.id, ids[0]!, WRONG, now)).toBe('ok');
      rush.stopRush(13, run.id, now);
    }
    const id = ids[0]!;
    expect(tactics.recordAttempt(13, id, true)).toMatchObject({ rated: true });
    expect(tactics.recordAttempt(13, id, true)).toMatchObject({ rated: false });
    expect(tactics.statsOf(13)).toMatchObject({ played: 1, solved: 1 });
    // And a puzzle tried there can come up in a rush.
    const run = rush.startRush(13, 'survival', now).run!;
    db.prepare('UPDATE rush_runs SET puzzle_id = ? WHERE id = ?').run(id, run.id);
    expect(rush.answerRush(13, run.id, id, WRONG, now)).toBe('ok');
    expect(db.prepare('SELECT mode, solved FROM tactics_attempts WHERE user_id = 13 AND puzzle_id = ? ORDER BY id').all(id)).toEqual([
      { mode: 'rush', solved: 0 }, { mode: 'rush', solved: 0 }, { mode: 'puzzle', solved: 1 }, { mode: 'rush', solved: 0 },
    ]);
  });

  it('is no puzzle of the day: solving that one in a rush leaves it to do', () => {
    addUser(14, 1200);
    const id = tactics.dailyPuzzle(14, DAY)!.id;
    const run = rush.startRush(14, 'survival').run!;
    db.prepare('UPDATE rush_runs SET puzzle_id = ? WHERE id = ?').run(id, run.id);
    expect(answer(14, true, Date.now()).result).toBe('ok');
    expect(tactics.dailyPuzzle(14, DAY)!.id).toBe(id);
    expect(tactics.dailyDone(14, DAY)).toBeNull();
    tactics.recordAttempt(14, id, true, DAY);
    expect(tactics.dailyDone(14, DAY)).toEqual({ solved: true });
    expect(tactics.dailyStreak(14, DAY)).toBe(1);
    expect(db.prepare('SELECT mode FROM tactics_attempts WHERE user_id = 14 AND daily_on IS NOT NULL').all()).toEqual([{ mode: 'puzzle' }]);
  });
});

describe('the routes', () => {
  const call = async (path: string, body?: unknown, as = cookie) => {
    const res = await routes.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: as },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as RushState & { counted?: boolean; error?: string } };
  };

  it('needs a login and valid input', async () => {
    expect((await call('/rush', undefined, '')).status).toBe(401);
    expect((await call('/rush/start', { mode: '3min' }, '')).status).toBe(401);
    expect((await call('/rush/start', { mode: '10min' })).status).toBe(400);
    expect((await call('/rush/answer', { run: 1, puzzle: 'x', moves: [] })).status).toBe(400);
    expect((await call('/rush/answer', { run: 1, puzzle: 'x', moves: ['rubbish'] })).status).toBe(400);
    expect((await call('/rush/answer', { run: 1, puzzle: 'x', solved: true, score: 999 })).status).toBe(400);
    expect((await call('/rush/stop', {})).status).toBe(400);
  });

  it('plays a run, judged by the server', async () => {
    const started = (await call('/rush/start', { mode: 'survival' })).json.run!;
    expect(started).toMatchObject({ mode: 'survival', score: 0, time_left_ms: null });
    // The end of the line, claimed after its first move only.
    const long = started.puzzle.moves.length > 2;
    if (long) expect((await call('/rush/answer', { run: started.id, puzzle: started.puzzle.id, moves: [started.puzzle.moves[1]] })).json.error).toBe('line_not_finished');
    const right = await call('/rush/answer', { run: started.id, puzzle: started.puzzle.id, moves: rightMoves(started.puzzle) });
    expect(right.json).toMatchObject({ counted: true, run: { score: 1, solved: 1 } });
    const again = await call('/rush/answer', { run: started.id, puzzle: started.puzzle.id, moves: rightMoves(started.puzzle) });
    expect(again.json).toMatchObject({ counted: false, run: { score: 1, solved: 1 } });
    // A reload finds the same puzzle.
    expect((await call('/rush')).json.run!.puzzle.id).toBe(right.json.run!.puzzle.id);
  });

  it('keeps other profiles out of a run', async () => {
    const run = (await call('/rush')).json.run!;
    await call('/rush/answer', { run: run.id, puzzle: run.puzzle.id, moves: ['a1a2'] }, otherCookie);
    await call('/rush/stop', { run: run.id }, otherCookie);
    expect((await call('/rush')).json.run).toMatchObject({ id: run.id, mistakes: 0 });
    const done = await call('/rush/stop', { run: run.id });
    expect(done.json).toMatchObject({ run: null, last: { ended_by: 'stopped', score: 1 }, best: { survival: 1 } });
  });

  it('goes with the profile when that is deleted', () => {
    db.prepare('DELETE FROM users WHERE id = 2').run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM rush_runs WHERE user_id = 2').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM tactics_attempts WHERE user_id = 2').get()).toEqual({ n: 0 });
  });
});
