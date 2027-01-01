import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduledHere,summarizeBreadth,summarizeAction } from '../scripts/market-review-snapshot.mjs';
const dec30=Date.parse('2026-12-30T14:30:00Z')/1000;
const dec31=Date.parse('2026-12-31T14:30:00Z')/1000;
const close=Date.parse('2026-12-31T21:00:00Z')/1000;
const row=(symbol,changePercent,price=100)=>({symbol,sector:'Financials',changePercent,currentPrice:price,perf1w:changePercent,perf1m:changePercent,perf3m:null,replayDaily:[[dec30,100],[dec31,price]],replayDay15m:[[close,price]],highLow52w:{high:120,low:80,sessionHigh:120,sessionLow:99,asOf:'2026-12-31T21:00:00Z'}});
test('session window handles DST, early close and holiday',()=>{
  assert.equal(scheduledHere(new Date('2026-12-31T20:45Z'),'45 20 * * 1-5'),true);
  assert.equal(scheduledHere(new Date('2026-07-06T19:45Z'),'45 19 * * 1-5'),true);
  assert.equal(scheduledHere(new Date('2026-12-24T17:45Z'),'45 17 * * 1-5'),true);
  assert.equal(scheduledHere(new Date('2027-01-01T20:45Z'),'45 20 * * 1-5'),false);
  assert.equal(scheduledHere(new Date('2026-12-31T19:45Z'),'45 19 * * 1-5'),false);
});
test('breadth distinguishes missing and stale, dates and close coverage',()=>{
  const stale={...row('OLD',10),replayDaily:[[dec30,100]],replayDay15m:[[dec30,100]]};
  const p={stocks:[row('A',1,101),row('B',-1,99),row('C',null),stale],benchmarks:[row('SPY',-1,99)],universeSize:5};
  const b=summarizeBreadth(p);
  assert.equal(b.session,'2026-12-31');
  assert.equal(b.periods.changePercent.up,1);
  assert.equal(b.periods.changePercent.down,1);
  assert.equal(b.periods.changePercent.missing,1);
  assert.equal(b.sessionCovered,3);
  assert.equal(b.closeBars,3);
  assert.equal(b.highLow52w.covered,4);
  assert.equal(b.movingAverages[20].covered,0);
  assert.equal(b.dailyAD[0].net,0);
  assert.equal(summarizeAction(p,{rows:[]},b).liveReplay.rowCount,3);
});
