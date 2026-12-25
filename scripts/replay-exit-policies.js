#!/usr/bin/env node
'use strict';
// Deep audit 2026-12-26: replay every real trade (sold + open) against Binance 3m klines and
// score an exit-policy grid (stop % × hold cap h). Streaming + resumable, low RAM, ~10 req/s.
// Usage: node scripts/replay-exit-policies.js [out.jsonl]   (default /tmp/replay-exit-policies.jsonl)
// Result rows: { id, sym, ts, state, actual, q, tpPct, tpBar, mae, nb, res: { 'stop|cap': [pnl, how] } }
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const mongoose=require('mongoose');
const fs=require('fs');
const OUT=process.argv[2]||'/tmp/replay-exit-policies.jsonl';
const STOPS=[null,1.5,2,2.5,3,3.5,4.5,6,10];
const CAPS=[null,1,2,3,4,6,8,12,24,48];
const FEE_MAKER=0.00075, FEE_TAKER=0.00075;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function kl(sym,start){for(let a=0;a<4;a++){try{const r=await fetch(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=3m&startTime=${start}&limit=1000`);if(r.status===429||r.status===418){await sleep(30000);continue}if(!r.ok)return null;return (await r.json()).map(k=>[+k[0],+k[2],+k[3],+k[4]]);}catch(e){await sleep(2000)}}return null}
(async()=>{
 await mongoose.connect(process.env.MONGODB_URI);
 const db=mongoose.connection.db;
 const trades=await db.collection('trades').find({state:{$in:['sold','holding','waiting_sell_recovery','selling']},buyFilledAt:{$ne:null},buyPrice:{$gt:0}}).project({symbol:1,buyPrice:1,buyQuoteQty:1,buyFilledAt:1,targetSellPrice:1,realizedPnl:1,state:1,sellFilledAt:1,botId:1,isDcaStack:1}).sort({buyFilledAt:1}).toArray();
 await mongoose.disconnect();
 const done=new Set();try{for(const l of fs.readFileSync(OUT,'utf8').split('\n'))if(l)try{done.add(JSON.parse(l).id)}catch(e){}}catch(e){}
 const out=fs.createWriteStream(OUT,{flags:'a'});
 let i=0;const N=trades.length;
 const worker=async()=>{while(i<N){const t=trades[i++];if(done.has(String(t._id)))continue;const ts=new Date(t.buyFilledAt).getTime();
   const k=await kl(t.symbol,ts);await sleep(120);
   if(!k||!k.length){out.write(JSON.stringify({id:String(t._id),skip:1})+'\n');continue}
   const bp=t.buyPrice;let tpPct=t.targetSellPrice&&t.targetSellPrice>bp?(t.targetSellPrice/bp-1):0.00281;if(tpPct>0.03)tpPct=0.00281; // bags whose target was moved
   const tp=bp*(1+tpPct);const q=t.buyQuoteQty||5.1;
   // first bar: the bar containing fill; ignore its pre-fill part → start from next bar
   const bars=k.filter(b=>b[0]>ts-180000).slice(1);
   const res={};
   // MAE before TP, time-to-TP
   let tpBar=-1,mae=0;for(let j=0;j<bars.length;j++){if(bars[j][1]>=tp){tpBar=j;break}mae=Math.min(mae,bars[j][2]/bp-1)}
   for(const s of STOPS)for(const c of CAPS){const key=(s??'n')+'|'+(c??'n');let pnl=null,how='';
     for(let j=0;j<bars.length;j++){const [ot,h,l,cl]=bars[j];const ageH=(ot+180000-ts)/3600000;
       if(s!=null&&l<=bp*(1-s/100)){const px=bp*(1-s/100)*0.999;pnl=q*(px/bp)-q-q*FEE_MAKER-q*(px/bp)*FEE_TAKER;how='stop';break} // conservative: stop first + 0.1% slip
       if(h>=tp){pnl=q*tpPct-q*FEE_MAKER*2;how='tp';break}
       if(c!=null&&ageH>=c){pnl=q*(cl/bp)-q-q*FEE_MAKER-q*(cl/bp)*FEE_TAKER;how='time';break}}
     if(pnl==null){const cl=bars.length?bars[bars.length-1][3]:bp;pnl=q*(cl/bp)-q-q*FEE_MAKER;how='open50h'}
     res[key]=[+pnl.toFixed(5),how]}
   out.write(JSON.stringify({id:String(t._id),sym:t.symbol,ts,state:t.state,actual:t.realizedPnl,q,tpPct,tpBar,mae:+mae.toFixed(4),nb:bars.length,res})+'\n');
   if(i%200===0)console.log('progress',i,'/',N);
 }};
 await Promise.all(Array.from({length:10},worker));
 out.end();console.log('done',N);process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
