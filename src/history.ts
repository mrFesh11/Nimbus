import type { Metrics, Runtime } from "./types";
import type { RawSample } from "./agent/protocol";
import { derive } from "./agent/derive";

export const periods = [1, 7, 30] as const;
export type Period = typeof periods[number];
export const minutes = {1:5, 7:30, 30:120};
const fields = ["cpu","ram","disk","net","load"] as const;
export type Row = { id:string; period:Period; ts:number; sums:number[]; counts:number[] };
export type Sample = Pick<Metrics,"ts"|"cpu"|"ramPct"|"diskPct"|"rxRate"|"load1">;
export function windowFor(period:Period, now:number) {
  const step = minutes[period]*60000;
  const end = Math.floor(now/step)*step;
  const size = period*86400000/step;
  return {start:end-(size-1)*step,end,step,size};
}

export function accumulate(id:string, period:Period, m:Sample, old?:Row):Row {
  const row = old ?? {id,period,ts:windowFor(period,m.ts).end,sums:fields.map(()=>0),counts:fields.map(()=>0)};
  [m.cpu,m.ramPct,m.diskPct,m.rxRate,m.load1].forEach((value,i)=>{
    if (value !== null && Number.isFinite(value)) {
      row.sums[i] += value;
      row.counts[i]++;
    }
  });
  return row;
}

export function agentRows(id:string, period:Period, samples:RawSample[]):Row[] {
  const rows = new Map<number,Row>();
  for (const p of derive(samples)) {
    const bucket = windowFor(period,p.ts).end;
    rows.set(bucket, accumulate(id,period,{ts:p.ts,cpu:p.cpu,ramPct:p.ram,diskPct:p.disk,rxRate:p.rx,load1:p.load1},rows.get(bucket)));
  }
  return [...rows.values()];
}

export function series(rows:Row[],period:Period,now:number) {
  const {start,size,step} = windowFor(period,now);
  const hist:Runtime["hist"] = {ts:Array.from({length:size},(_,i)=>start+i*step),cpu:[],ram:[],disk:[],net:[],load:[]};
  fields.forEach(k=>hist[k]=Array(size).fill(null));
  for (const row of rows) {
    const index = (row.ts-start)/step;
    if (row.period!==period || !Number.isInteger(index) || index<0 || index>=size) continue;
    fields.forEach((key,i)=>{ if(row.counts[i]) hist[key][index]=row.sums[i]/row.counts[i]; });
  }
  return hist;
}

export type StoreName = "samples" | "agent" | "agentMeta";
let connection:Promise<IDBDatabase>|undefined;
function open() {
  if (!connection) {
    connection = new Promise<IDBDatabase>((resolve,reject)=>{
      const req = indexedDB.open("nimbus-metrics-v1",2);
      req.onupgradeneeded = (e) => {
        const db=req.result;
        if (e.oldVersion<1) {
          const store=db.createObjectStore("samples",{keyPath:["id","period","ts"]});
          store.createIndex("age",["period","ts"]);
        }
        if (e.oldVersion<2) {
          db.createObjectStore("agent",{keyPath:["id","ts"]}).createIndex("ts","ts");
          db.createObjectStore("agentMeta",{keyPath:"id"});
        }
      };
      req.onerror=()=>reject(req.error);
      req.onsuccess=()=>{
        const db=req.result;
        db.onversionchange=()=>{db.close(); connection=undefined;};
        db.onclose=()=>{connection=undefined;};
        resolve(db);
      };
    }).catch(e=>{connection=undefined;throw e;});
  }
  return connection;
}
export async function transact(names:StoreName[], mode:IDBTransactionMode, work:(tx:IDBTransaction)=>void) {
  const db=await open();
  return new Promise<void>((resolve,reject)=>{
    const tx=db.transaction(names,mode);
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error ?? new Error("History transaction aborted"));
    try { work(tx); }
    catch (e) { tx.abort(); reject(e); }
  });
}
const run = (mode:IDBTransactionMode, work:(store:IDBObjectStore)=>void) =>
  transact(["samples"],mode,tx=>work(tx.objectStore("samples")));

// Each successful poll commits all resolutions together. Never store SSH details.
export async function record(id:string,m:Metrics) {
  await run("readwrite",store=>{
    for (const p of periods) {
      const req=store.get([id,p,windowFor(p,m.ts).end]);
      req.onsuccess=()=>store.put(accumulate(id,p,m,req.result));
    }
  });
}
export function forget(id:string) {
  return transact(["samples","agent","agentMeta"],"readwrite",tx=>{
    tx.objectStore("samples").delete(IDBKeyRange.bound([id],[id,[]]));
    tx.objectStore("agent").delete(IDBKeyRange.bound([id],[id,[]]));
    tx.objectStore("agentMeta").delete(id);
  });
}
export const AGENT_KEEP_SEC = 31*86400;
export function prune(now=Date.now()) {
  return transact(["samples","agent"],"readwrite",tx=>{
    const store=tx.objectStore("samples");
    for(const p of periods) {
      const range=IDBKeyRange.bound([p],[p,windowFor(p,now).start],false,true);
      const req=store.index("age").openKeyCursor(range);
      req.onsuccess=()=>{
        const cursor=req.result;
        if(cursor){ store.delete(cursor.primaryKey); cursor.continue(); }
      };
    }
    const agent=tx.objectStore("agent");
    const old=agent.index("ts").openKeyCursor(IDBKeyRange.upperBound(Math.floor(now/1000)-AGENT_KEEP_SEC,true));
    old.onsuccess=()=>{
      const cursor=old.result;
      if(cursor){ agent.delete(cursor.primaryKey); cursor.continue(); }
    };
  });
}
export async function readHistory(id:string,period:Period,now=Date.now()) {
  const {start,end,step}=windowFor(period,now);
  let rows:Row[]=[];
  let raw:RawSample[]=[];
  await transact(["samples","agent"],"readonly",tx=>{
    const req=tx.objectStore("samples").getAll(IDBKeyRange.bound([id,period,start],[id,period,end]));
    req.onsuccess=()=>{ rows=req.result; };
    const a=tx.objectStore("agent").getAll(IDBKeyRange.bound([id,Math.floor(start/1000)-600],[id,Math.ceil((end+step)/1000)]));
    a.onsuccess=()=>{ raw=a.result; };
  });
  return series([...rows,...agentRows(id,period,raw)],period,now);
}
