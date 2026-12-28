import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { ensureTacticsAttempts } from '../src/dbMigrations.js';

// An install from before puzzle rush: one try per puzzle, enforced by the
// primary key. `daily_on` came later, by ALTER TABLE; `daily: false` is an
// install from before that, which skips straight to this version.
function oldInstall({ daily = true } = {}): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE);
    CREATE TABLE rush_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE tactics_attempts (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      puzzle_id TEXT NOT NULL,
      solved INTEGER NOT NULL CHECK(solved IN (0, 1)),
      rating_before REAL NOT NULL,
      rating_after REAL NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, puzzle_id)
    );
    CREATE INDEX idx_tactics_attempts_user ON tactics_attempts(user_id, created_at DESC);
    INSERT INTO users (id, username) VALUES (1, 'a'), (2, 'b');
    INSERT INTO rush_runs (id, user_id) VALUES (1, 1), (2, 1);
    INSERT INTO tactics_attempts VALUES
      (1, 'zz', 1, 1200, 1350.25, '2026-09-01 10:00:00'),
      (1, 'aa', 0, 1350.25, 1290.5, '2026-09-01 10:00:00'),
      (2, 'zz', 0, 1200, 1100, '2026-09-02 10:00:00');
  `);
  if (daily) db.exec(`ALTER TABLE tactics_attempts ADD COLUMN daily_on TEXT; UPDATE tactics_attempts SET daily_on = '2026-09-01' WHERE user_id = 1 AND puzzle_id = 'aa'`);
  return db;
}

const COLUMNS = 'user_id, puzzle_id, solved, rating_before, rating_after, created_at, daily_on';
const rows = (db: Database.Database, columns = COLUMNS) => db.prepare(`SELECT rowid AS n, ${columns} FROM tactics_attempts ORDER BY rowid`).all() as Record<string, unknown>[];
const add = (db: Database.Database, user: number, puzzle: string, mode?: string, run?: number) => mode
  ? db.prepare('INSERT INTO tactics_attempts (user_id, puzzle_id, solved, rating_before, rating_after, mode, run_id) VALUES (?, ?, 1, 1, 1, ?, ?)').run(user, puzzle, mode, run)
  : db.prepare('INSERT INTO tactics_attempts (user_id, puzzle_id, solved, rating_before, rating_after) VALUES (?, ?, 1, 1, 1)').run(user, puzzle);
const objects = (db: Database.Database) => db.prepare(`SELECT name, sql FROM sqlite_master WHERE tbl_name = 'tactics_attempts' AND sql IS NOT NULL ORDER BY name`).all() as { name: string; sql: string }[];

describe('ensureTacticsAttempts', () => {
  it('keeps every row as mode "puzzle", in the same order', () => {
    const db = oldInstall();
    const before = rows(db);
    expect(ensureTacticsAttempts(db)).toBe(true);
    expect(rows(db)).toEqual(before);
    expect(rows(db, 'mode, run_id').map((r) => [r.mode, r.run_id])).toEqual([['puzzle', null], ['puzzle', null], ['puzzle', null]]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('takes an install from before the puzzle of the day', () => {
    const db = oldInstall({ daily: false });
    expect(ensureTacticsAttempts(db)).toBe(true);
    expect(rows(db).map((r) => [r.puzzle_id, r.daily_on])).toEqual([['zz', null], ['aa', null], ['zz', null]]);
  });

  it('does nothing the second time', () => {
    const db = oldInstall();
    ensureTacticsAttempts(db);
    add(db, 1, 'zz', 'rush', 1);
    const [before, schema] = [rows(db, '*'), objects(db)];
    expect(ensureTacticsAttempts(db)).toBe(false);
    expect(rows(db, '*')).toEqual(before);
    expect(objects(db)).toEqual(schema);
  });

  it('allows one rated try per puzzle, and one per run in a rush', () => {
    const db = oldInstall();
    ensureTacticsAttempts(db);
    expect(() => add(db, 1, 'zz')).toThrow(/UNIQUE/);
    add(db, 1, 'zz', 'rush', 1);
    add(db, 1, 'zz', 'rush', 2);
    expect(() => add(db, 1, 'zz', 'rush', 2)).toThrow(/UNIQUE/);
    add(db, 1, 'new');
  });

  it('ends up with the same table as a fresh install', () => {
    const old = oldInstall();
    ensureTacticsAttempts(old);
    const fresh = new Database(':memory:');
    expect(ensureTacticsAttempts(fresh)).toBe(false);
    // Only the name is written differently: "tactics_attempts" after the rename.
    const plain = (db: Database.Database) => objects(db).map((o) => ({ ...o, sql: o.sql.replace('"tactics_attempts"', 'tactics_attempts') }));
    expect(plain(old)).toEqual(plain(fresh));
  });

  it('leaves everything as it was when it fails', () => {
    const db = oldInstall();
    // Something is in the way of the new table.
    db.exec('CREATE TABLE tactics_attempts_new (x)');
    const [before, schema] = [rows(db), objects(db)];
    expect(() => ensureTacticsAttempts(db)).toThrow();
    expect(rows(db)).toEqual(before);
    expect(objects(db)).toEqual(schema);
  });

  it('still deletes the attempts with the profile', () => {
    const db = oldInstall();
    ensureTacticsAttempts(db);
    add(db, 1, 'zz', 'rush', 1);
    db.prepare('DELETE FROM users WHERE id = 1').run();
    expect(rows(db).map((r) => r.user_id)).toEqual([2]);
  });
});
