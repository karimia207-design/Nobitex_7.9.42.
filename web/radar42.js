'use strict';
// Read-only shadow plans. No execution/notification dependencies.
(function(root){
const minute=60000, key='nb:radar42:v1';
function plan(op,p,bars,atr){
  const c=op.coin, ask=+c.bestAsk, bid=+c.bestBid, r=op.analysis?.risk;
  if(!(ask>=bid&&bid>0&&atr>0&&bars.length>=30&&c.volume>=p.minVolume))return;
  const spread=2*(ask-bid)/(ask+bid);
  if(!(spread<=p.maxSpread))return;
  const last=bars.at(-1), level=Math.max(...bars.slice(-9,-1).map(x=>x.h));
  const early=last.c>last.o&&last.c>bars.at(-2).c&&Math.abs(last.c-level)<=atr*.6;
  if(!early&&!op.triggerContextReady&&!op.technicalTriggerReady&&!op.trigger5Ready)return;
  const ref=op.triggerLevel>0?op.triggerLevel:level;
  const low=op.entryLow>0?op.entryLow:ref*.997, high=op.entryHigh>0?op.entryHigh:ref*1.008;
  const stop=Math.min(...bars.slice(-5).map(x=>x.l))-.2*atr;
  if(!(stop>0&&ask>stop&&ref>stop&&ask>=low))return;
  // Confirmed 15m pivots with two closed bars on either side. Never skip a closer overhead cap.
  const targets=[];
  for(let i=2;i<bars.length-2;i++){
    const h=bars[i].h;
    if(h>ask&&bars.slice(i-2,i+3).every(x=>x.h<=h))targets.push({price:h-Math.max(.15*atr,h*.0015),source:'15m'});
  }
  if(r?.ceiling>ask)targets.push({price:r.takeProfit>ask?r.takeProfit:0,source:r.resistanceSource||'classic'});
  targets.sort((a,b)=>a.price-b.price);
  const base={symbol:c.nobitexSymbol,at:c.quoteAt,ask,bid,low,high,stop,early,bar:last.t,stage:op.pipelineStage||op.state,strategy:op.strategyId||null,classicRR:r?.rrNet??null,reason:String(op.executionBlockers?.[0]||op.reasons?.[0]||'خارج از مسیر اصلی').slice(0,200)};
  if(!targets.length)return {...base,status:'noTarget'};
  const {price:target,source}=targets[0];
  const buy=(1+p.slippageRate)/(1-p.feeRate), sell=(1-spread/2)*(1-p.slippageRate)*(1-(p.sellFeeRate??p.feeRate));
  const minRR=Math.max(2,p.minRR), cap=Math.min(high,stop/.92,(target+minRR*stop)*sell/((1+minRR)*buy));
  const risk=ask*buy-stop*sell, rr=(target*sell-ask*buy)/risk;
  if(![cap,risk,rr].every(Number.isFinite)||!(risk>0&&sell>0))return;
  const status=target<=ask||cap<low||low<=stop||bid<=stop?'weak':ask>cap?'late':'watch';
  return {...base,target,source,cap,rr,minRR,buy,sell,spread,status};
}
function update(row,c,op,now){
  const t=c?.quoteAt;
  if(now-row.last>90000||now<row.last)return 'gap';
  if(!c||t<=row.last||!(t<=now&&now-t<=15000&&c.bestBid>0&&c.bestAsk>=c.bestBid)||c.marketClosed)return;
  row.last=t;
  if(t-row.at>60*minute)return 'timeout';
  if(op?.triggerReady)return 'confirmed';
  const bid=+c.bestBid;
  if(bid<=row.stop||bid>=row.target){
    row.exitBid=bid;
    // Observed bid already incorporates the exit spread.
    row.netPct=100*(bid*row.sell/(1-row.spread/2)/(row.ask*row.buy)-1);
    return bid<=row.stop?'stop':'target';
  }
}
function create(storage){
  let rows=[],live=[],error=false,checked=0,at=0;
  try{const saved=JSON.parse(storage.getItem(key)||'[]');if(Array.isArray(saved))rows=saved.filter(x=>x&&typeof x.symbol==='string'&&Number.isFinite(x.last)).slice(-500);}catch{error=true;}
  const rejectKey=key+':rejects';
  let rejected=[];
  try{const saved=JSON.parse(storage.getItem(rejectKey)||'[]');if(Array.isArray(saved))rejected=saved.filter(x=>x&&typeof x.symbol==='string').slice(-400);}catch{error=true;}
  function scan(coins,states,p,frames,now){
    at=now;checked=0;live=[];
    const bySymbol=new Map(coins.map(c=>[c.nobitexSymbol,c])),seen=new Set();
    let dirty=false;
    for(const row of rows){
      if(!row.outcome){
        const c=bySymbol.get(row.symbol),prev=row.last;
        const result=update(row,c,states.get(c?.id),now);
        if(result){row.outcome=result;row.end=now;dirty=true;}
        if(Math.floor(prev/minute)!==Math.floor(row.last/minute))dirty=true;
      }
      if(!row.outcome||now-row.at<60*minute)seen.add(row.symbol);
    }
    const known=new Set(rejected.map(x=>`${x.symbol}:${x.bar}:${x.status}`));
    let rejectDirty=false;
    for(const c of coins){
      const op=states.get(c.id);
      if(!op||op.triggerReady||op.triggerCandidateReady||c.marketClosed||!(c.quoteAt<=now&&now-c.quoteAt<=15000))continue;
      const frame=frames(op);if(!frame)continue;
      checked++;
      const item=plan({...op,coin:c},p,frame.bars,frame.atr);if(!item)continue;
      live.push(item);
      if(item.status!=='watch'){
        const id=`${item.symbol}:${item.bar}:${item.status}`;
        if(!known.has(id)){known.add(id);rejected.push(item);rejectDirty=true;}
        continue;
      }
      if(seen.has(item.symbol)||!p.costAssumptionsConfirmed)continue;
      if(rows.length>=500){const idx=rows.findIndex(x=>x.outcome);if(idx<0)continue;rows.splice(idx,1);}
      rows.push({...item,last:item.at});seen.add(item.symbol);dirty=true;
    }
    if(rejectDirty)rejected=rejected.slice(-400);
    if(dirty||rejectDirty)try{
      if(dirty||error)storage.setItem(key,JSON.stringify(rows));
      if(rejectDirty||error)storage.setItem(rejectKey,JSON.stringify(rejected));
      error=false;
    }catch{error=true;}
  }
  return {scan,report:()=>({version:'7.9.42',mode:'shadow-bid-samples',at,checked,error,live,rows,rejected})};
}
const api={create,plan,update};
if(typeof module!=='undefined')module.exports=api;else root.Radar42=api;
})(globalThis);
