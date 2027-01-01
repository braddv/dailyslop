import { buildSignalSnapshot } from '../api/_lib/signals.js';
import { dailyCapturePlan } from '../api/_lib/capture-session.js';

const NY = 'America/New_York';
const fmt = new Intl.DateTimeFormat('en-CA', {timeZone: NY, year:'numeric',month:'2-digit',day:'2-digit'});
const date = t => fmt.format(new Date(t));
const finite = Number.isFinite;
const round = n => finite(n) ? Math.round(n*1000)/1000 : null;
const unique = rows => [...new Map(rows.filter(s=>s?.symbol).map(s=>[s.symbol,s])).values()];
const series = (s,field='replayDaily') => new Map((s[field]||[]).filter(p=>finite(p?.[0])&&finite(p?.[1])&&p[1]>0).map(p=>[date(p[0]*1000),p[1]]).sort((a,b)=>a[0].localeCompare(b[0])));
const last = s => [...series(s).keys()].at(-1);
const mean = values => values.length ? round(values.reduce((a,b)=>a+b,0)/values.length) : null;
const fields = ['changePercent','perf1w','perf1m','perf3m'];
const ad = vals => {
  const valid=vals.filter(finite), up=valid.filter(v=>v>0).length, down=valid.filter(v=>v<0).length;
  return {up,down,flat:valid.length-up-down,valid:valid.length,missing:vals.length-valid.length,net:up-down,ratio:down?round(up/down):null,pctUp:valid.length?round(100*up/valid.length):null};
};
const breadth = rows => Object.fromEntries(fields.map(f=>[f,ad(rows.map(r=>r[f]))]));
const compactRow = s => ({symbol:s.symbol,sector:s.sector,subIndustry:s.subIndustry,price:round(s.currentPrice),marketCap:round(s.marketCap),...Object.fromEntries(fields.map(k=>[k,round(s[k])]))});
function grouped(rows, key) {
  const groups = new Map();
  for(const r of rows){const k=r[key]||'Unclassified'; if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}
  return [...groups].map(([name,items])=>({name,total:items.length,...breadth(items),meanReturns:Object.fromEntries(fields.map(f=>[f,mean(items.map(r=>r[f]).filter(finite))]))}));
}
function planFor(day) {
  const plan=dailyCapturePlan(new Date(day+'T20:00:00Z'));
  if(plan.skipReason)return null;
  const hour=Number(new Intl.DateTimeFormat('en-US',{timeZone:NY,hour:'numeric',hourCycle:'h23'}).format(new Date(plan.cutoff*1000)));
  return {...plan,close:plan.cutoff+(hour===13?0:7200)};
}
export function scheduledHere(now, cron) {
  const plan=planFor(date(now));
  if(!plan)return false;
  const [minute,hour]=cron.trim().split(/\s+/).map(Number);
  const target=new Date(Date.parse(plan.sessionDate+'T00:00:00Z')+(hour*60+minute)*60000).getTime()/1000;
  return [plan.close-900,plan.close+600].includes(target);
}

export function summarizeBreadth(payload) {
  const benchmarks=unique(payload.benchmarks||[]);
  const spy=benchmarks.find(s=>s.symbol==='SPY');
  const session=spy&&last(spy);
  if(!session||!planFor(session))throw new Error('No valid SPY session in breadth payload');
  const plan=planFor(session), all=unique(payload.stocks||[]).filter(s=>!s.isBenchmark&&!s.isSector);
  const active=all.filter(s=>last(s)===session);
  const stocks=active.filter(s=>finite(s.changePercent));
  const histories=new Map(all.map(s=>[s.symbol,series(s)]));
  const dates=[...series(spy).keys()].slice(-64), daily=dates.slice(1).map((d,i)=>{
    const vals=all.map(s=>{const p=histories.get(s.symbol), a=p.get(dates[i]),b=p.get(d);return finite(a)&&finite(b)?b-a:null;});
    return {session:d,...ad(vals)};
  });
  let cumulative=0;for(const d of daily){cumulative+=d.net;d.cumulative=cumulative;}
  const ma=Object.fromEntries([20,50].map(n=>{
    const vals=active.map(s=>{const p=histories.get(s.symbol);const prices=dates.slice(-n).map(d=>p.get(d));return prices.length===n&&prices.every(finite)?prices.at(-1)-prices.reduce((a,b)=>a+b,0)/n:null;});
    return [n,{above:vals.filter(v=>finite(v)&&v>0).length,covered:vals.filter(finite).length,pctAbove:vals.some(finite)?round(100*vals.filter(v=>finite(v)&&v>0).length/vals.filter(finite).length):null}];
  }));
  const ranges=all.filter(s=>{const r=s.highLow52w;return r&&[r.high,r.low,r.sessionHigh,r.sessionLow].every(finite)&&r.low>0&&r.high>r.low&&r.sessionLow>0&&r.sessionHigh>=r.sessionLow&&finite(Date.parse(r.asOf))&&date(Date.parse(r.asOf))===session;});
  const highs=ranges.filter(s=>s.highLow52w.sessionHigh>=s.highLow52w.high), lows=ranges.filter(s=>s.highLow52w.sessionLow<=s.highLow52w.low);
  const ranked=[...stocks].sort((a,b)=>b.changePercent-a.changePercent), cap=[...stocks].filter(s=>finite(s.marketCap)&&s.marketCap>0).sort((a,b)=>b.marketCap-a.marketCap);
  const closeBars=active.filter(s=>(s.replayDay15m||[]).some(p=>p[0]===plan.close&&finite(p[1]))).length;
  const cutoff=Math.min(plan.close,Math.max(...(spy.replayDay15m||[]).filter(p=>finite(p[0])&&finite(p[1])&&date(p[0]*1000)===session).map(p=>p[0])));
  const total=payload.universeSize??all.length;
  return {session,asOf:payload.asOf,cacheFresh:payload.cacheFresh,failures:payload.failures,universeSize:total,returned:all.length,sessionCovered:active.length,closeBars,scheduledClose:new Date(plan.close*1000).toISOString(),cutoff:finite(cutoff)?new Date(cutoff*1000).toISOString():null,closeBarCoverage:active.length?round(closeBars/active.length):0,periods:breadth(active),sectors:grouped(active,'sector'),financials:grouped(active.filter(s=>s.sector==='Financials'),'subIndustry'),benchmarks:benchmarks.map(s=>({...compactRow(s),session:last(s)})),movingAverages:ma,highLow52w:{covered:ranges.length,missingOrStale:total-ranges.length,highs:highs.length,lows:lows.length,net:highs.length-lows.length,highSymbols:highs.map(s=>s.symbol),lowSymbols:lows.map(s=>s.symbol)},dailyAD:daily,topMovers:ranked.slice(0,10).map(compactRow),bottomMovers:ranked.slice(-10).reverse().map(compactRow),concentration:{equalWeightMean:mean(stocks.map(s=>s.changePercent)),top10CapMean:mean(cap.slice(0,10).map(s=>s.changePercent)),otherCapCoveredMean:mean(cap.slice(10).map(s=>s.changePercent)),marketCapCovered:cap.length}};
}
const scoreFields=['positiveShort','positiveLong','negativeShort','negativeLong'];
const scores=r=>Object.fromEntries(scoreFields.map((k,i)=>[k,round(r[k]??r[['positive_short','positive_long','negative_short','negative_long'][i]])]));
function summarizeSignals(rows) {
  const buckets={};
  for(const r of rows)for(const b of r.buckets||[]){const key=(r.isSector??r.is_sector?'sector:':'stock:')+b;(buckets[key]??=[]).push({symbol:r.symbol,sector:r.sector,...scores(r),return1d:round(r.return1d??r.return_1d),return1w:round(r.return1w??r.return_1w),return1m:round(r.return1m??r.return_1m)});}
  return Object.fromEntries(Object.entries(buckets).map(([key,vals])=>{const bearish=/weakness|laggard|breakdown|bounce/.test(key);vals.sort((a,b)=>(bearish?b.negativeShort-a.negativeShort:b.positiveShort-a.positiveShort));return [key,{count:vals.length,top:vals.slice(0,5)}]}));
}
export function summarizeAction(payload, history, breadth) {
  const groups=new Map();
  for(const r of history?.rows||[]){const t=new Date(r.snapshot_at).toISOString();if(!groups.has(t))groups.set(t,[]);groups.get(t).push(r);}
  const times=[...groups.keys()].sort(), stored=times.slice(-2).map(t=>({snapshotAt:t,rowCount:groups.get(t).length,buckets:summarizeSignals(groups.get(t))}));
  const cutoff=Date.parse(breadth.cutoff)/1000;
  if(!finite(cutoff)||breadth.closeBarCoverage<0.5&&breadth.cutoff===breadth.scheduledClose)return {stored,liveReplay:null,reason:'Insufficient cutoff coverage'};
  const priorTimes=times.filter(t=>Date.parse(t)<cutoff*1000&&date(Date.parse(t))<breadth.session).slice(-5);
  const prior=priorTimes.map(t=>new Map(groups.get(t).map(r=>[r.symbol,scores(r)])));
  const live=buildSignalSnapshot(payload,cutoff,prior).rows;
  return {stored,priorTimes,liveReplay:{method:'Repository server replay signal engine; not browser Action Board ranking',snapshotAt:breadth.cutoff,rowCount:live.length,buckets:summarizeSignals(live)}};
}
export function summarizeMacro(p) {
  if(!Array.isArray(p.instruments)||p.instruments.length<12)throw new Error('Incomplete macro payload');
  return {asOf:p.asOf,cacheFresh:p.cacheFresh,failures:p.failures,macroState:p.macroState,macroRegime:p.macroRegime,systematicTrend:p.systematicTrend,relationships:p.relationships?.map(({replayDaily,replayDay15m,replayWeekHourly,...r})=>r),instruments:p.instruments.map(s=>({...compactRow(s),session:last(s),name:s.name,change:round(s.change),trend:s.trend,systematicTrend:s.systematicTrend}))};
}
async function load(url){const response=await fetch('https://dailyslop.ai/api/'+url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(120000)});if(!response.ok)throw new Error(url+' HTTP '+response.status);return response.json();}
function emit(section,data){console.log('DAILYSLOP_REPORT '+section+' '+JSON.stringify(data));}
async function main() {
  if(process.env.GITHUB_EVENT_NAME==='schedule'&&!scheduledHere(new Date(),process.env.REPORT_CRON||'')){console.log('Not the matching US equity-session close window');return;}
  const [sector,macro,history]=await Promise.allSettled([load('sector-ad'),load('intermarket'),load('signal-history?limit=6&compact=true')]);
  const errors={};
  let breadth;
  if(sector.status==='fulfilled'){try{breadth=summarizeBreadth(sector.value);emit('breadth',breadth);}catch(e){errors.breadth=e.message;}}else errors.breadth=sector.reason.message;
  if(macro.status==='fulfilled'){try{emit('macro',summarizeMacro(macro.value));}catch(e){errors.macro=e.message;}}else errors.macro=macro.reason.message;
  if(history.status==='fulfilled'&&breadth){try{emit('action',summarizeAction(sector.value,history.value,breadth));}catch(e){errors.action=e.message;}}else errors.action=history.status==='rejected'?history.reason.message:'Breadth unavailable';
  emit('status',{generatedAt:new Date().toISOString(),session:breadth?.session??null,errors});
  if(Object.keys(errors).length)process.exitCode=1;
}
if(import.meta.url===new URL('file://'+process.argv[1]).href)await main();
