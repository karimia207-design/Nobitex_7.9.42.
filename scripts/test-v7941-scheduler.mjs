import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
const fail = (message) => { throw new Error(message); };
function sliceBetween(source, startToken, endToken) {
  const start = source.indexOf(startToken);
  const end = source.indexOf(endToken, start);
  if (start < 0 || end < 0) fail(`Could not extract ${startToken}`);
  return source.slice(start, end);
}

const wsCode = sliceBetween(app, 'function wsChannelPlan(', 'function wsSync(');
const liquidityCode = sliceBetween(app, 'function marketLiquidityScore(', 'function setUniverse(');
const frameCode = sliceBetween(app, 'async function fetchTriggerFramePatch(', 'async function ensureOpportunityFrames(');
const state = {
  WS_CHANNEL_BUDGET: 440,
  WS_BASE_CANDLE_SYMBOLS: 130,
  WS_CANDIDATE_SYMBOLS: 55,
  scannerActive: () => true,
  frameDue: () => true,
  analyzeTimeframe: () => { throw new Error('analyzeTimeframe should not run for unready test frames'); },
  calls: [],
  pending: []
};
state.fetchTimeframe = (coin, key, priority) => {
  state.calls.push({ symbol: coin.nobitexSymbol, key, priority });
  return new Promise((resolve) => state.pending.push({ key, resolve }));
};
const context = vm.createContext(state);
vm.runInContext(`${wsCode}\n${liquidityCode}\n${frameCode}`, context);

const ranked = Array.from({ length: 237 }, (_, i) => ({
  id: `id${i}`,
  nobitexSymbol: `C${i}USDT`,
  volume: 1_000_000 - i * 100,
  bestBid: 1,
  bestAsk: 1.001,
  quoteAt: Date.now()
}));
const candidates = ranked.slice(0, 55).map((coin, i) => ({ coin, near: i < 10 }));
const modes = [
  { name: 'full', orderbooks: 56, base: 130, candidateFrames: 55, candidateStats: false, marketStatsAll: true },
  { name: 'balanced', orderbooks: 9, base: 130, candidateFrames: 55, candidateStats: true, marketStatsAll: false },
  { name: 'economy', orderbooks: 3, base: 40, candidateFrames: 12, candidateStats: true, marketStatsAll: false }
];
for (const mode of modes) {
  const channels = context.wsChannelPlan(ranked, candidates, 'MODALUSDT', mode.name);
  assert.ok(channels.size <= 440, `${mode.name}: channel budget exceeded`);
  assert.equal([...channels].filter((x) => x.startsWith('public:orderbook-')).length, mode.orderbooks, `${mode.name}: orderbook allocation changed`);
  assert.equal(channels.has('public:market-stats-all'), mode.marketStatsAll, `${mode.name}: global stats stream mismatch`);
  assert.equal(channels.has('public:market-stats-C0USDT'), mode.candidateStats, `${mode.name}: candidate stats stream mismatch`);
  assert.ok(channels.has('public:trades-MODALUSDT'), `${mode.name}: modal trades channel missing`);
  assert.ok(channels.has('public:candle-MODALUSDT-240'), `${mode.name}: modal 4h channel missing`);
  assert.ok(channels.has(`public:candle-C${mode.base - 1}USDT-60`), `${mode.name}: broad 1h coverage truncated`);
  assert.ok(channels.has(`public:candle-C${mode.base - 1}USDT-240`), `${mode.name}: broad 4h coverage truncated`);
  assert.ok(channels.has(`public:candle-C${mode.candidateFrames - 1}USDT-5`), `${mode.name}: candidate 5m channel missing`);
  assert.ok(channels.has(`public:candle-C${mode.candidateFrames - 1}USDT-15`), `${mode.name}: candidate 15m channel missing`);
  if (mode.name === 'economy') {
    assert.ok(!channels.has('public:candle-C12USDT-5'), 'economy must cap candidate short frames');
  }
  if (mode.name === 'balanced') {
    assert.equal(channels.size, 440, 'balanced plan should remain within the full planned allocation');
  }
}

const now = Date.now();
const tight = context.marketLiquidityScore({ volume: 1_000_000, bestBid: 1, bestAsk: 1.001, quoteAt: now }, now);
const wide = context.marketLiquidityScore({ volume: 1_000_000, bestBid: 1, bestAsk: 1.04, quoteAt: now }, now);
const stale = context.marketLiquidityScore({ volume: 1_000_000, bestBid: 1, bestAsk: 1.001, quoteAt: now - 120_000 }, now);
assert.ok(tight > wide, 'tighter spread should improve market-liquidity rank');
assert.ok(tight > stale, 'stale quotes must not receive a live-spread quality bonus');
assert.equal(context.marketLiquidityScore({ volume: 0 }, now), -Infinity, 'zero-volume market should not get a positive rank');

// Both 5m and 15m jobs must be enqueued before either resolves; REST itself remains serialized by requestJob.
const fakeCoin = { id: 'asset-1', nobitexSymbol: 'ASSETUSDT' };
const frameTask = context.fetchTriggerFramePatch(fakeCoin, ['15m', '5m', '5m'], 20);
await Promise.resolve();
assert.equal(state.calls.length, 2, 'both short frames should be enqueued in the same dispatch');
assert.deepEqual(state.calls.map((x) => x.key), ['5m', '15m']);
assert.equal(state.calls[0].priority, 21, '5m receives only a bounded one-point priority bump');
assert.equal(state.calls[1].priority, 20, '15m retains the base priority');
for (const item of state.pending) {
  item.resolve({
    ready: false,
    candles: [],
    source: 'test',
    pair: 'ASSETUSDT',
    stale: false,
    networkError: null,
    error: null,
    validation: null,
    fetchedAt: now,
    quality: { quality: 0 }
  });
}
const fetched = await frameTask;
assert.deepEqual(Array.from(Object.keys(fetched)).sort(), ['15m', '5m'].sort());

assert.match(app, /const MAX_BACKGROUND_TRIGGER_JOBS = 2/);
assert.match(app, /const ready=executionEligible&&ev\.ready===true/);
assert.match(app, /if\(!prefs\.costAssumptionsConfirmed\)globalMissing\.push\(/);
assert.match(app, /P90 انتظار REST/);
assert.match(app, /بیشترین انتظار پایش/);
assert.match(app, /triggerMonitorActive\.add\(monitorId\)/);
assert.match(app, /triggerMonitorActive\.delete\(monitorId\)/);

console.log('v7.9.42 scheduler tests passed: WebSocket tier order and budgets, liquidity ranking, short-frame concurrent enqueue, and strict entry gates.');
