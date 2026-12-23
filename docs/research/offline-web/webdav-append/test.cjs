const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright-core'),fs=require('fs'),assert=require('node:assert/strict');
const opts=JSON.parse(fs.readFileSync(0,'utf8'));
const chromiumPath=[process.env.CHROMIUM,'/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome'].filter(Boolean).find((candidate)=>{try{fs.accessSync(candidate,fs.constants.X_OK);return true}catch{return false}});
if(!chromiumPath)throw Error('Chromium not found. Set CHROMIUM.');
(async()=>{
 const browser=await chromium.launch({executablePath:chromiumPath,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
 try{
 const page=await browser.newPage();await page.goto(opts.shell);
 const step=(op,scenario='round')=>page.evaluate(async ({opts,op,scenario,code})=>{
   const {readWebdavVault}=await import('/read.mjs');const cfg={endpoint:opts.base+scenario+'/',username:opts.username,password:opts.password};
   const sort=(rs)=>rs.sort((a,b)=>{for(const i of [0,1,2])if(a[i]!==b[i])return a[i]<b[i]?-1:1;return 0});
   try{
     const inventory=op==='read'?await readWebdavVault(cfg):()=>readWebdavVault(cfg);
     if(op==='read')return sort([...inventory.registers.values()].map(c=>[c.kind,c.id,c.field,c.value,c.stamp]));
     return await (0,eval)('('+code+')')(opts,cfg,inventory,op);
   }catch(e){if(e.code)return {error:e.code};throw e}
 },{op,scenario,opts,code:fs.readFileSync(__dirname+'/candidate.js','utf8')});
 if(process.argv[2]==='read'){console.log(JSON.stringify(await step('read')));return}
 assert.deepEqual(await step('read'),opts.rows);
 const result=await step('prepare');assert.equal(result.state,'pending','missing frozen browser append after complete 159-field read');
 assert.match(result.device,/^[0-9a-f]{12}$/);assert.match(result.stamp,/^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/);
 const name='/lists/log/'+result.device+'-0000000001.jsonl'; assert(!fs.existsSync('dav/round'+name));
 for(const [scenario,error] of Object.entries({encrypted:'encrypted-vault',future:'unsupported-vault',old:'unsupported-vault',wrong:'wrong-vault',malformed:'malformed-vault'}))assert.deepEqual(await step('prepare',scenario),{error});
 const control=await step('fixtureOnly','conflict');assert.deepEqual(control.bytes,result.bytes);
 const lost=await step('lost');assert.equal(lost.state,'pending');assert.equal(lost.reason,'AbortError');assert.deepEqual(lost.bytes,result.bytes);
 assert.deepEqual([...fs.readFileSync('dav/round'+name)],result.bytes);
 await page.reload();const recovered=await step('retry');assert.equal(recovered.state,'acked');assert.equal(recovered.status,412);assert.deepEqual(recovered.bytes,result.bytes);
 assert.equal((await step('retry')).state,'idle');
 fs.writeFileSync('dav/conflict'+name,Buffer.from(Buffer.from(result.bytes).toString('utf8').replace('"seq":1,"count":1','"count":1,"seq":1')),{flag:'wx'});
 const collision=await step('collision','conflict');assert.equal(collision.state,'pending');assert.equal(collision.status,412);assert.equal(collision.reason,'byte-conflict');assert.deepEqual(collision.bytes,result.bytes);
 const deliveredPrep=await step('prepare','created');assert.equal(deliveredPrep.state,'pending');
 assert.match(deliveredPrep.device,/^[0-9a-f]{12}$/);assert.match(deliveredPrep.stamp,/^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/);
 const deliveredName='/lists/log/'+deliveredPrep.device+'-0000000001.jsonl';assert(!fs.existsSync('dav/created'+deliveredName));
 const delivered=await step('deliver','created');assert.equal(delivered.state,'acked');assert.equal(delivered.status,201);assert.deepEqual(delivered.bytes,deliveredPrep.bytes);
 assert.deepEqual([...fs.readFileSync('dav/created'+deliveredName)],deliveredPrep.bytes);
 await page.reload();const deliveredIdle=await step('deliver','created');assert.equal(deliveredIdle.state,'idle');
 console.log(JSON.stringify({state:recovered.state,device:result.device,stamp:result.stamp,lost:lost.reason,retry:recovered.status,conflict:collision.reason,delivered:{state:delivered.state,status:delivered.status,device:deliveredPrep.device,stamp:deliveredPrep.stamp},deliveredIdle:deliveredIdle.state}));
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
