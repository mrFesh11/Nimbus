import {it,expect} from "vitest";
import {windowFor,series,accumulate,periods} from "./history";
const ts = Date.UTC(2026,1,1);
const sample = {ts,cpu:24,ramPct:0,diskPct:null,rxRate:0,load1:0.6};
it("keeps independent denominators for partial metrics and accepts zero",()=>{
  const row=accumulate("a",1,sample);
  accumulate("a",1,{...sample,cpu:36,ramPct:null,rxRate:14},row);
  const h=series([row],1,ts);
  expect(h.cpu.at(-1)).toBe(30);
  expect(h.ram.at(-1)).toBe(0);
  expect(h.disk.at(-1)).toBeNull();
  expect(h.net.at(-1)).toBe(7);
});
for (const period of periods) it("aligns intervals and keeps gaps for "+period+" days",()=>{
  const {start,step,size}=windowFor(period,ts);
  expect(size*step).toBe(period*86400000);
  const rows=[start-1,start,ts-step-1,ts,ts+step].map(t=>accumulate("a",period,{...sample,ts:t}));
  const h=series(rows,period,ts);
  expect(h.ts).toHaveLength(size);
  expect(h.cpu.filter(x=>x!==null)).toHaveLength(3);
  expect(h.cpu.slice(-3)).toEqual([24,null,24]);
});
