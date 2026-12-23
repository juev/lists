async (o,cfg,read,op)=>{
 const base=cfg.endpoint, headers={Authorization:'Basic '+btoa(cfg.username+':'+cfg.password)};
 if(!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(o.base)||!base.startsWith(o.base))throw Error('loopback fixture only');
 const req=(path,extras={})=>fetch(base+path,{headers,cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(6000),...extras});
 const enc=new TextEncoder();
 const equal=async(res,body)=>{
  if(res.status!==200||res.headers.get('content-length')!==String(body.length))return false;
  const bytes=new Uint8Array(await res.arrayBuffer());return bytes.length===body.length&&bytes.every((x,i)=>x===body[i]);
 };
 const check=async()=>{
  const r=await req('lists/vault.json');if(r.status!==200||Number(r.headers.get('content-length'))>512)return 'missing-or-invalid';
  const raw=new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(await r.arrayBuffer());
  if(raw===o.vault)return null;
  let v;try{v=JSON.parse(raw)}catch{return 'malformed-vault'}
  return v.format===4?'encrypted-vault':v.format!==2?'unsupported-vault':'wrong-vault';
 };
 const error=await check();if(error)return {error};
 const inv=await read();if(inv.vault.format!==2||inv.vault.id!==JSON.parse(o.vault).vault)throw Error('changed');
 const slot='fixture:'+base;
 let record=JSON.parse(localStorage.getItem(slot));
 if(op==='prepare'||op==='fixtureOnly'){
  if(record||inv.registers.size!==159||!o.rows.every(([k,i,f,v,t])=>{const r=inv.registers.get([k,i,f].join('\0'));return r?.stamp===t&&JSON.stringify(r.value)===JSON.stringify(v)}))throw Error('not clean fixture');
  const hex=(n,w)=>n.toString(16).padStart(w,'0');
  const control=op==='fixtureOnly'?JSON.parse(localStorage.getItem('fixture:'+o.base+'round/')):null;
  const device=control?.device??Array.from(crypto.getRandomValues(new Uint8Array(6)),b=>hex(b,2)).join('');
  if(device in inv.cursors)throw Error('device already present');
  const [mm,cc]=o.rows.map(r=>r[4]).sort().at(-1).split('-').map(v=>parseInt(v,16));
  const now=Date.now();const stamp=control?.stamp??(hex(now>mm?now:mm+(cc===65535?1:0),12)+'-'+hex(now>mm||cc===65535?0:cc+1,4)+'-'+device);
  const bytes=[...enc.encode(JSON.stringify({v:2,device,seq:1,count:1})+'\n'+JSON.stringify({k:'task',i:o.task,f:'title',v:o.title,t:stamp})+'\n')];
  record={base,vault:o.vault,device,stamp,path:'lists/log/'+device+'-0000000001.jsonl',seq:1,bytes,state:'pending'};
  localStorage.setItem(slot,JSON.stringify(record));return record;
 }
 if(record?.state==='acked')return {state:'idle'};
 if(!record||record.base!==base||record.vault!==o.vault||!/^lists\/log\/[0-9a-f]{12}-0000000001\.jsonl$/.test(record.path))throw Error('binding');
 const again=await check();if(again)return {error:again};
 const abort=new AbortController();const call=req(record.path,{method:'PUT',headers:{...headers,'If-None-Match':'*','Content-Type':'application/octet-stream'},body:new Uint8Array(record.bytes),signal:AbortSignal.any([abort.signal,AbortSignal.timeout(9000)])}).catch(e=>({reason:e.name}));
 if(op==='lost'){
  const committed=await fetch('/commit');if(!committed.ok)throw Error('not committed');abort.abort();const x=await call;await fetch('/release');return {...record,reason:x.reason};
 }
 const resp=await call;const status=resp.status;
 if(status!==201&&status!==412)return {...record,status,reason:'unconfirmed'};
 if(!await equal(await req(record.path),record.bytes))return {...record,status,reason:'byte-conflict'};
 localStorage.setItem(slot,JSON.stringify({...record,state:'acked'}));return {...record,status,state:'acked'};
}
