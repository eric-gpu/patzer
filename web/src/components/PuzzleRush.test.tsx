// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api', () => ({ api: { get, post } }));
vi.mock('../lib/sounds', () => ({ soundForMove: vi.fn(), inferMoveFlagsFromSan: vi.fn(), playSound: vi.fn() }));
vi.mock('framer-motion', () => ({
  motion: { div: ({ children, className }: { children?: React.ReactNode; className?: string }) => <div className={className}>{children}</div> },
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
let board: { fen: string; movable?: boolean; arrows?: { orig: string; dest?: string }[]; onMove?: (uci: string) => void };
vi.mock('./ChessBoard', () => ({ default: (p: typeof board) => { board = p; return <div data-testid="board" />; } }));

import i18n from '../i18n';
import { useAuth } from '../state/auth';
import PuzzleRush from './PuzzleRush';
import TacticsPuzzles from './TacticsPuzzles';

// Black blunders with …Nf6, White mates on f7.
const MATE = { id: 'abc', fen: 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3', moves: ['g8f6', 'h5f7'], rating: 450, themes: ['mate'] };
// …Re7, Rd8+ Re8, Rxe8#.
const TWO = { id: 'saPhZ', fen: '4r1k1/4Bppp/4p3/1n6/4nP2/8/1PP3PP/3R1RK1 b - - 0 24', moves: ['e8e7', 'd1d8', 'e7e8', 'd8e8'], rating: 500, themes: ['mate'] };
const BEST = { '3min': 12, '5min': 0, survival: 0 };
const tally = { score: 0, solved: 0, mistakes: 0, streak: 0, best_streak: 0 };
const run = (over = {}) => ({ id: 7, mode: '3min', ...tally, answers: [], time_left_ms: 180_000, puzzle: MATE, ...over });
const RESULT = { id: 7, mode: '3min', ...tally, score: 1, solved: 1, mistakes: 1, best_streak: 1, ended_by: 'time', best: 12, new_best: false, rating: 1234, rating_change: -15, review: [{ puzzle: MATE, solved: true }, { puzzle: TWO, solved: false }] };
const idle = (last: unknown = null) => ({ run: null, last, best: BEST, rating: last ? 1234 : null });
// A few ms on top: the query cache tells its components on the next timer.
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms + 5); });
/** Time going by in small steps, so the page renders in between as it does in a browser. */
const pass = async (ms: number) => { for (let i = 0; i < ms; i += 100) await flush(95); };
const move = (uci: string) => act(() => board.onMove!(uci));
const button = (name: string | RegExp) => screen.getByRole('button', { name });

async function open(state: unknown) {
  get.mockResolvedValue(state);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PuzzleRush onLeave={() => {}} /></QueryClientProvider>);
  await flush();
}

beforeEach(async () => { vi.useFakeTimers(); await i18n.changeLanguage('en'); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); useAuth.setState({ user: null }); });

describe('PuzzleRush', () => {
  it('is one button away on the Puzzles tab', async () => {
    get.mockResolvedValue({ puzzle: null });
    const onRush = vi.fn();
    render(<QueryClientProvider client={new QueryClient()}><TacticsPuzzles onRush={onRush} /></QueryClientProvider>);
    await flush();
    fireEvent.click(button('Puzzle rush'));
    expect(onRush).toHaveBeenCalledTimes(1);
  });

  it('offers three modes with their bests and starts the chosen one', async () => {
    await open(idle());
    expect(screen.getByText('Best: 12')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /5 minutes/ }));
    post.mockResolvedValue({ ...idle(), run: run({ mode: '5min', time_left_ms: 300_000 }) });
    fireEvent.click(button('Start'));
    await flush();
    expect(post).toHaveBeenCalledWith('/api/tactics/rush/start', { mode: '5min' });
    expect(screen.getByRole('timer').textContent).toBe('5:00');
  });

  it('shows your rush rating once there is one, and what the last run changed', async () => {
    await open(idle());
    expect(screen.queryByText(/Rush rating/)).toBeNull();
    cleanup();
    await open(idle(RESULT));
    expect(screen.getByText('Rush rating: 1234')).toBeTruthy();
    fireEvent.click(button('Look at your last run'));
    expect(screen.getByTestId('rush-rating').textContent).toBe('Rush rating: 1234 (\u2066−15\u2069)');
    cleanup();
    await open(idle({ ...RESULT, rating_change: null }));
    fireEvent.click(button('Look at your last run'));
    expect(screen.getByTestId('rush-rating').textContent).toBe('Rush rating: 1234');
  });

  it('suggests the mode without a clock to children', async () => {
    useAuth.setState({ user: { id: 1, username: 'k', role: 'user', profile: { audience: 'kid' } } as never });
    await open(idle());
    expect((screen.getByRole('radio', { name: /Survival/ }) as HTMLInputElement).checked).toBe(true);
  });

  it('sends your moves of the whole line and goes on with the next puzzle', async () => {
    await open({ ...idle(), run: run({ puzzle: TWO }) });
    expect(board.movable).toBe(false);
    await flush(300);
    expect(board.movable).toBe(true);
    move('d1d8');
    expect(post).not.toHaveBeenCalled();
    await flush(300);
    post.mockResolvedValue({ ...idle(), run: run({ score: 1, solved: 1, streak: 1, answers: [true] }) });
    move('d8e8');
    expect(post).toHaveBeenCalledWith('/api/tactics/rush/answer', { run: 7, puzzle: 'saPhZ', moves: ['d1d8', 'd8e8'] });
    expect(screen.getByRole('status').textContent).toBe('Right! +1');
    expect(board.movable).toBe(false);
    await flush(350);
    expect(screen.getByTestId('rush-score').textContent).toBe('1');
    expect(screen.getByRole('status').textContent).toMatch(/White to move/);
  });

  it('takes another checkmate than the line\'s and leaves it on the board', async () => {
    const mates = { ...MATE, id: 'x', fen: '6k1/5ppp/7r/8/8/8/Q4PPP/1R4K1 b - - 0 1', moves: ['h6h5', 'a2a8'] };
    await open({ ...idle(), run: run({ puzzle: mates }) });
    await flush(300);
    post.mockResolvedValue({ ...idle(), run: run() });
    move('b1b8');
    expect(screen.getByRole('status').textContent).toBe('Right! +1');
    expect(board.fen).toMatch(/^1R4k1\//);
  });

  it('shows the right move after a wrong one', async () => {
    await open({ ...idle(), run: run() });
    await flush(300);
    post.mockResolvedValue({ ...idle(), run: run({ puzzle: TWO, mistakes: 1, answers: [false] }) });
    move('h5e5');
    expect(post).toHaveBeenCalledWith('/api/tactics/rush/answer', { run: 7, puzzle: 'abc', moves: ['h5e5'] });
    expect(screen.getByRole('status').textContent).toContain('Qxf7#');
    expect(board.arrows).toEqual([expect.objectContaining({ orig: 'h5', dest: 'f7' })]);
    await flush(1100);
    expect(screen.getByRole('img', { name: '1 / 3' })).toBeTruthy();
  });

  it('ends at the moment the time is over, even if the device slept through it', async () => {
    await open({ ...idle(), run: run({ time_left_ms: 60_000 }) });
    post.mockResolvedValue(idle(RESULT));
    // Sleep: the clock on the wall goes on, timers don't.
    vi.setSystemTime(Date.now() + 59_000);
    await flush(200);
    expect(screen.getByRole('timer').textContent).toBe('0:01');
    expect(post).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 3_600_000);
    await flush(200);
    await flush();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/api/tactics/rush/stop', { run: 7 });
    expect(screen.getByText("Time's up!")).toBeTruthy();
    expect(screen.getByTestId('rush-result').textContent).toBe('1');
  });

  it('does not give back the time the board pauses after an answer', async () => {
    await open({ ...idle(), run: run({ time_left_ms: 60_000 }) });
    await flush(300);
    post.mockResolvedValue({ ...idle(), run: run({ puzzle: TWO, mistakes: 1, answers: [false], time_left_ms: 59_000 }) });
    move('h5e5');
    await flush(1200);
    expect(screen.getByRole('timer').textContent).toBe('0:58');
  });

  describe('when the time runs out while an answer is on its way', () => {
    const server = (answer: () => Promise<unknown>, stop: () => Promise<unknown> = async () => idle(RESULT)) =>
      post.mockImplementation((path: string) => (path.endsWith('/answer') ? answer() : stop()));
    const later = (ms: number, then: () => unknown) => new Promise((resolve, reject) => {
      setTimeout(() => { try { resolve(then()); } catch (e) { reject(e); } }, ms);
    });
    const offline = () => { throw new Error('offline'); };
    const start = async () => {
      await open({ ...idle(), run: run({ time_left_ms: 1000 }) });
      await flush(300);
    };
    const over = () => screen.queryByText("Time's up!");

    it('ends the run after the pause', async () => {
      await start();
      server(async () => ({ ...idle(), run: run({ puzzle: TWO, mistakes: 1, answers: [false], time_left_ms: 690 }) }));
      move('h5e5');
      await pass(1000);
      expect(over()).toBeNull();
      await pass(500);
      expect(post).toHaveBeenLastCalledWith('/api/tactics/rush/stop', { run: 7 });
      expect(over()).toBeTruthy();
    });

    it('sends the answer again by itself when it got lost', async () => {
      await start();
      let tries = 0;
      server(() => (++tries === 1 ? later(1200, offline) : Promise.resolve(idle(RESULT))));
      move('h5f7');
      await pass(4000);
      expect(post.mock.calls.map((c) => c[0])).toEqual(['/api/tactics/rush/answer', '/api/tactics/rush/answer']);
      expect(over()).toBeTruthy();
    });

    it('keeps trying while there is no connection', async () => {
      await start();
      let tries = 0;
      server(async () => offline(), async () => (++tries < 4 ? offline() : idle(RESULT)));
      await pass(5000);
      expect(screen.getByRole('alert')).toBeTruthy();
      await pass(5000);
      expect(over()).toBeTruthy();
    });

    it('does not wait for a reply that never comes', async () => {
      await start();
      let tries = 0;
      server(() => (++tries === 1 ? new Promise(() => {}) : Promise.resolve(idle(RESULT))));
      move('h5f7');
      await pass(15_000);
      expect(over()).toBeTruthy();
    });
  });

  it('does not pass off an older run as the result of one without an answer', async () => {
    await open({ ...idle({ ...RESULT, id: 6 }), run: run() });
    post.mockResolvedValue(idle({ ...RESULT, id: 6 }));
    fireEvent.click(button('End run'));
    await flush();
    expect(screen.queryByTestId('rush-result')).toBeNull();
    expect(button('Start')).toBeTruthy();
  });

  it('asks the server where the run stands when the tab comes back', async () => {
    await open({ ...idle(), run: run() });
    get.mockResolvedValue({ ...idle(), run: run({ time_left_ms: 42_000 }) });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await flush();
    expect(screen.getByRole('timer').textContent).toBe('0:42');
  });

  it('keeps an answer that could not be sent, and sends it again', async () => {
    await open({ ...idle(), run: run() });
    await flush(300);
    post.mockRejectedValueOnce(new Error('offline'));
    move('h5f7');
    await flush(400);
    expect(screen.getByRole('alert')).toBeTruthy();
    post.mockResolvedValue({ ...idle(), run: run({ puzzle: TWO, score: 1, solved: 1, streak: 1, answers: [true] }) });
    fireEvent.click(button('Try again'));
    await flush();
    expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('rush-score').textContent).toBe('1');
  });

  it('lets you look at a finished run again without rating anything', async () => {
    await open(idle(RESULT));
    fireEvent.click(button('Look at your last run'));
    expect(button('Puzzle 1: solved')).toBeTruthy();
    fireEvent.click(button('Puzzle 2: not solved'));
    expect(screen.getByText('Puzzle 2 of 2')).toBeTruthy();
    await flush(800);
    post.mockResolvedValue({ text: null, story: null });
    move('f1f2');
    await flush();
    expect(post.mock.calls.map((c) => c[0])).not.toContain('/api/tactics/attempt');
    expect(screen.queryByText(/counts as not solved/)).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Back to the result' })[0]!);
    expect(screen.getByTestId('rush-result').textContent).toBe('1');
  });
});
