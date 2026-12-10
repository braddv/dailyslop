import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const require=createRequire(import.meta.url);
const {summarize}=require('../public/shared/high-low-breadth.js');
const {extractHighLowRange,newestHighLowRange}=require('../api/_lib/high-low-range.js');
const range=(overrides={})=>({high:100,low:40,sessionHigh:90,sessionLow:60,asOf:'2026-12-09T21:00:00Z',...overrides});
const stock=(symbol,overrides={})=>({symbol,sector:'Information Technology',highLow52w:range(overrides)});
test('counts session touches after price pulls back, ties, both extremes and sector participation',()=>{
 const result=summarize([stock('HIGH',{sessionHigh:100}),stock('LOW',{sessionLow:40}),stock('BOTH',{sessionHigh:110,sessionLow:39}),stock('NEITHER')]);
 assert.deepEqual(result.highs.map(s=>s.symbol),['BOTH','HIGH']);assert.deepEqual(result.lows.map(s=>s.symbol),['BOTH','LOW']);assert.equal(result.net,0);assert.equal(result.ratio,1);assert.equal(result.covered,4);assert.deepEqual(result.sectors[0],{sector:'Information Technology',highs:2,lows:2,covered:4});
});
test('missing data stays unknown, stale sessions are excluded, and tickers are deduplicated',()=>{
 const result=summarize([stock('NEW',{sessionHigh:101}),stock('NEW',{asOf:'2026-12-08T21:00:00Z'}),stock('STALE',{asOf:'2026-12-08T21:00:00Z',sessionLow:39}),{symbol:'MISSING'},stock('INVALID',{low:null}),{...stock('SPY'),isBenchmark:true}]);
 assert.equal(result.total,4);assert.equal(result.covered,1);assert.equal(result.missing,2);assert.equal(result.stale,1);assert.equal(result.lows.length,0);assert.equal(result.ratio,null);
 assert.equal(summarize([{symbol:'MISSING'}]).covered,0);
});
test('uses Eastern sessions across UTC midnight and does not infer annual lows from closing replays',()=>{
 const result=summarize([stock('EVENING',{asOf:'2026-12-10T01:00:00Z'}),stock('CLOSE')]);assert.equal(result.covered,2);assert.equal(result.session,'2026-12-09');
 assert.equal(extractHighLowRange({fiftyTwoWeekHigh:100,regularMarketPrice:30}),null);
 assert.equal(extractHighLowRange({fiftyTwoWeekHigh:100,fiftyTwoWeekLow:40,regularMarketDayHigh:101,regularMarketDayLow:60,regularMarketTime:1796850000}).sessionHigh,101);
 const newer=range();assert.equal(newestHighLowRange(newer,range({asOf:'2026-12-08T21:00:00Z'})),newer);
});
test('quote pipeline keeps the most recent range metadata through cache merging',async()=>{
 const module={exports:{}};const stocks=Array.from({length:101},(_,i)=>({symbol:'S'+i,security:'Stock '+i,sector:'Technology',currentPrice:80,lastClose:79,highLow52w:range({asOf:'2026-12-08T21:00:00Z'})}));
 const intraday={stocks:stocks.map(s=>({symbol:s.symbol,highLow52w:range({sessionHigh:100}),replayDay15m:[],replayWeekHourly:[]})),asOf:'2026-12-09T21:00:00Z',failures:[]};
 vm.runInNewContext(readFileSync(new URL('../api/sector-ad.js',import.meta.url),'utf8'),{module,console,Date,URL,Map,Set,setTimeout,require:path=>path==='./_lib/high-low-range'?{extractHighLowRange,newestHighLowRange}:path==='./_lib/cache'?{readSharedCache:async key=>key.includes('intraday')?intraday:{stocks,benchmarks:[],failures:[],asOf:'2026-12-08T21:00:00Z'},writeSharedCache:async()=>{}}:{stocks},fetch:()=>assert.fail('Valid cache must be reused')});
 const res={setHeader(){},status(){return this;},json(value){this.value=value;}};await module.exports({query:{}},res);assert.equal(res.value.stocks[0].highLow52w.asOf,'2026-12-09T21:00:00Z');assert.equal(res.value.stocks[0].highLow52w.sessionHigh,100);
});

test('coverage includes constituents omitted entirely by the quote provider',()=>{
 const result=summarize([stock('ONLY')],5);assert.equal(result.total,5);assert.equal(result.covered,1);assert.equal(result.missing,4);
});
