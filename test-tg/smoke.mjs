import {registerHooks} from 'node:module'
import {DatabaseSync} from 'node:sqlite'
import assert from 'node:assert/strict'
const sql=new DatabaseSync(':memory:')
sql.exec('CREATE TABLE records(id TEXT PRIMARY KEY, bucket TEXT NOT NULL,value TEXT NOT NULL,revision INTEGER NOT NULL)')
globalThis.testDB=Object.fromEntries(['run','get','all'].map(m=>[m,async(s,p={})=>sql.prepare(s)[m](p)]))
const sdk='export const db=globalThis.testDB,api={},tasks={},kv={incr:async()=>1},fetch=(...args)=>globalThis.mockFetch(...args)'
registerHooks({resolve(name,ctx,next){return name==='sdk'?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(sdk)}:next(name,ctx)}})
const {default:call}=await import('../tgcloud/endpoints/api.js')
await import('../tgcloud/handlers/message.js')
await import('../tgcloud/handlers/pre_checkout_query.js')
await import('../tgcloud/tasks/tryon.js')
const {get,put}=await import('../tgcloud/lib/store.js')
const req=(path,body={},id=7)=>call({method:'POST',path:'/api/'+path,body},{initData:{user:{id}}})
assert.equal((await call({},{})).status,401)
assert.equal((await req('auth',{id:8})).body.user.tg_id,7)
assert.equal((await req('admin/users-list')).status,403)
assert.equal((await req('achievements')).body.items.length,9)
const claims=await Promise.all([req('loyalty/claim'),req('loyalty/claim')])
assert.equal(claims[0].body.added+claims[1].body.added,1)
await put('users',7,{...await get('users',7),bonus_balance:10})
const swap=()=>req('referral/convert',{requestId:'test-1234'})
const pair=await Promise.all([swap(),swap()])
assert.equal(pair[0].body.tries_added+pair[1].body.tries_added,1)
assert.equal((await get('users',7)).balance,2)
assert.equal((await get('users',7)).bonus_balance,0)
console.log('OK: module imports, authentication, admin guard, achievements, concurrent claims and exchanges')
const {remote,convert}=await import('../mac/records.mjs')
const record=convert('users',{tg_id:'42',balance:4,own_tries:2})
const importer=Function('api','db',remote.replace("import {db,api} from 'sdk'","").replace('export default','return'))({getMe:async()=>({username:'GFstyleroom_bot'})},testDB)
assert.equal(await importer({rows:[record]}),1)
assert.equal(await importer({rows:[record]}),1)
assert.equal((await get('users',42)).balance,6)
await assert.rejects(importer({rows:[{...record,value:'{}'}]}))
assert.equal((await get('users',42)).balance,6)
console.log('OK: import, repeated import, conflict protection')
assert.equal((await req('create-invoice',{productType:'pack10'})).body.success,false)
const {inspect}=await import('../mac/check.mjs')
const empty=async()=>({revision:0})
assert.equal(await inspect(async()=>'ExampleTestBot',empty),null)
assert.ok(await inspect(async()=>'GFstyleroom_bot',empty))
assert.ok(await inspect(async()=>'ExampleTestBot',async()=>({revision:0,canonical_modules:{x:'code'}})))
assert.ok(await inspect(async()=>'ExampleTestBot',async()=>({revision:1})))
assert.ok(await inspect(async()=>{throw Error()},empty))
const {list}=await import('../tgcloud/lib/store.js')
const {tables,retained}=await import('../mac/records.mjs')
assert.equal(new Set([...tables,...retained]).size,31)
assert.equal(JSON.parse(convert('gifts',{gift_code:'legacy',claimed:false}).value).requires_review,true)
const sample=Array.from({length:2955},(_,i)=>convert('products',{id:i+1,is_active:i<446}))
for(let i=0;i<sample.length;i+=40)await importer({rows:sample.slice(i,i+40)})
assert.equal((await list('products',true)).length,446)
assert.equal((await list('products')).length,2955)
console.log('OK: 31 source tables, legacy gifts, 2955 mock products, 446 active')

const {api,kv}=await import('sdk')
kv.get=async()=>null
const balance=async()=> (await get('users',7)).balance
const initial=await balance()
const missing=await req('tryon',{requestId:'test-missing-key',humanImg:'data:image/jpeg;base64,/9j/'+'A'.repeat(48)})
assert.match(missing.body.error,/временно недоступен/)
assert.equal(await balance(),initial)
await put('users',7,{...await get('users',7),is_admin:true})
assert.equal((await req('admin/users-list')).status,200)
await put('settings','payments_enabled',{value:'true'})
await put('subscriptions','monthly',{id:'monthly',name:'Test',price:100,tries:12,duration_days:30,enabled:true})
let invoice
api.createInvoiceLink=async data=>{invoice=data;return 'mock'}
api.answerPreCheckoutQuery=async data=>data.ok
const {payment,preCheckout}=await import('../tgcloud/lib/commerce.js')
for(const productType of ['custom_tries','sub_monthly']){
  assert.equal((await req('create-invoice',{productType,tries:3})).body.invoiceLink,'mock')
  const q={id:'checkout',from:{id:7},currency:'XTR',invoice_payload:invoice.payload,total_amount:invoice.prices[0].amount}
  assert.equal(await preCheckout({...q,total_amount:1}),false)
  assert.equal(await preCheckout(q),true)
  const pay={...q,telegram_payment_charge_id:'test-'+productType}
  const event={from:q.from,successful_payment:pay}
  assert.equal(await payment(event),true)
  assert.equal(await payment(event),false)
  if(productType==='sub_monthly')assert.equal((await get('users',7)).sub_tries_left,12)
  else assert.equal(await balance(),initial+3)
  const refund={from:q.from,refunded_payment:pay}
  assert.equal(await payment(refund),true)
  assert.equal(await payment(refund),false)
  assert.equal(await balance(),initial)
  assert.ok(!(await get('users',7)).sub_tries_left)
}
console.log('OK: missing AI key, admin access, mock Stars checkout, subscriptions, duplicate events and refunds')
const edit=(action,body,id)=>req('admin/products/'+action,body,id)
await put('products',1,{id:1,category:'test',is_active:true})
assert.equal((await edit('rename',{productId:1,newName:'Denied'},42)).status,403)
assert.equal((await edit('rename',{productId:1,newName:'  New  '})).body.name,'New')
assert.equal((await get('products',1)).name,'New')
assert.equal((await edit('clear-category',{category:'all',mode:'delete'})).status,400)
for(const mode of ['hide','delete']){
  assert.equal((await edit('clear-category',{category:'test',mode})).body.affected,1)
  assert.equal((await get('products',2)).is_active,true)
  assert.equal((await get('products',1))?.is_active,mode==='hide'?false:undefined)
}
console.log('OK: admin product rename and category isolation')

const {tasks}=await import('sdk')
const {pollTryon}=await import('../tgcloud/lib/clothesTryon.js')
const queue=[]
tasks.enqueue=async (name,args)=>queue.push(args)
kv.get=async()=> 'mock'

await put('products',2,{id:2,is_active:true,name:'Жакет',category:'top',image_url:'https://test.wb.ru/images/1.webp'})
let submitted=0
for(const success of [false,true]){
  const requestId='mock-request-'+Number(success)
  const before=await balance()
  globalThis.mockFetch=async(url,opts)=>{
    if(opts.method==='POST')submitted++
    const data=opts.method==='POST'?{request_id:requestId}:url.endsWith('/status')?{status:'COMPLETED',error:!success}:{images:[{url:'https://fal.media/mock.webp'}]}
    return {ok:true,status:200,json:async()=>data}
  }
  const start=()=>req('tryon',{requestId,itemId:2,humanImg:'data:image/jpeg;base64,/9j/'+'A'.repeat(48)})
  assert.equal((await start()).body.pending,true)
  assert.equal((await start()).body.pending,true)
  assert.equal(await balance(),before-1)
  const job=queue.find(j=>j.request===requestId)
  assert.ok(job)
  await Promise.all([pollTryon(job),pollTryon(job)])
  const result=(await req('tryon-status',{jobId:requestId})).body
  assert.equal(result.success,success)
  assert.equal(await balance(),before-Number(success))
  assert.equal((await start()).body.success,success)
}
assert.equal(submitted,2)
assert.equal((await list('tryon_history')).length,1)
console.log('OK: try-on debit, failure refund, retry, duplicate poll, history')
const wish=async (id,body)=> (await req('wishes',body,id)).body
const {slug}=await wish(7,{action:'create'})
assert.match(slug,/^[a-f0-9]{24}$/)
const add={slug,action:'add',shape:1,text:'Счастья!',anonymous:true,seal:true}
await Promise.all([wish(42,add),wish(42,add)])
const sealed=await wish(7,{slug})
assert.equal(sealed.count,1)
assert.ok(sealed.toys[0].locked&&!sealed.toys[0].text)
const clock=Date.now
Date.now=()=>sealed.toys[0].open+1
const opened=(await wish(7,{slug})).toys[0]
assert.equal(opened.text,add.text)
assert.equal(opened.name,null)
assert.ok(!opened.author)
assert.equal((await wish(42,{slug,action:'report',n:1})).success,false)
for(let id=100;id<112;id++){
  await put('users',id,{tg_id:id})
  await wish(id,{...add,seal:false})
}
assert.equal((await wish(100,{slug})).toys[0].text,undefined)
assert.equal((await wish(7,{slug,page:1})).toys.length,1)
assert.equal((await wish(7,{...add,text:'https://test.test'})).success,false)
await wish(7,{slug,action:'report',n:1})
assert.equal((await wish(7,{slug})).toys[0].hidden,true)
Date.now=clock
console.log('OK: sealed wishes, anonymous authors, deduplication, pagination, reports')
const {garmentPhoto}=await import('../tgcloud/lib/clothesProducts.js')
const backup='https://basket-16.wbbasket.ru/vol2439/part243969/243969634/images/big/1.webp'
const garment=garmentPhoto({image_url:'https://spb-basket-cdn-03.geobasket.ru/vol2439/part243969/243969634/images/hq/1.webp',fallback_url:backup})
assert.equal(garment,'https://gf-images.maxgamingbrawlstars.workers.dev/?url='+encodeURIComponent(backup))
assert.equal(garmentPhoto({fallback_url:backup.replace('.ru/','.ru.example.org/')}),null)
console.log('OK: WB garment delivery and host validation')

const day=new Date(Date.now()+10800000).toISOString().slice(0,10)
assert.equal((await get('fal_budget',day)).used,2)
const photo='data:image/jpeg;base64,/9j/'+'A'.repeat(48)
const attempt={requestId:'budget-test-0001',itemId:2,humanImg:photo}
await put('settings','fal_daily_limit',{value:2})
const beforeLimit=await balance()
assert.match((await req('tryon',attempt)).body.error,/Дневной лимит/)
assert.equal(await balance(),beforeLimit)
assert.equal(await get('active_tryons',7),null)
assert.equal(submitted,2)
assert.equal((await req('auth')).body.first_free_tries,0)
assert.equal(await balance(),beforeLimit)
assert.match((await req('tryon',{...attempt,humanImg:photo+'A'.repeat(500000)})).body.error,/слишком большое/)
assert.ok(!sql.prepare("SELECT 1 FROM records WHERE instr(value,?)>0").get(photo))
assert.ok(!JSON.stringify(queue).includes(photo))
kv.incr=async k=>k.startsWith('starts:')?9:1
assert.match((await req('tryon',attempt)).body.error,/Подожди минуту/)
kv.incr=async k=>k.startsWith('api:7:')?121:1
assert.equal((await req('auth')).status,429)
assert.equal((await req('auth',{},42)).status,200)
assert.equal(submitted,2)
console.log('OK: daily cap, balance, welcome, photo privacy and throttling')

const dec=await req('wishes',{action:'create',seal:true,date:'dec'},42)
const opening=new Date(dec.body.open+10800000)
assert.equal(opening.getUTCMonth(),11)
assert.equal(opening.getUTCDate(),25)
assert.equal(opening.getUTCHours(),0)
assert.ok(dec.body.open>Date.now())
console.log('OK: next December opening at Moscow midnight')
kv.incr=async()=>1
await Promise.all([1,2].map(()=>wish(42,{slug,action:'like'})))
assert.equal((await wish(7,{slug,action:'game'})).likes,1)
const oldBonus=(await get('users',7)).bonus_balance
await Promise.all([1,2].map(()=>wish(7,{slug,action:'claim'})))
assert.equal((await get('users',7)).bonus_balance,oldBonus+2)
const {treePhoto}=await import('../tgcloud/lib/holiday.js')
const photoMsg={from:{id:42},photo:[{file_unique_id:'a'}]}
Date.now=()=>Date.UTC(2026,11,27)
await Promise.all([treePhoto(photoMsg),treePhoto(photoMsg)])
assert.equal((await wish(42,{action:'game'})).letters,1)
Date.now=()=>Date.UTC(2026,11,28)
assert.match(await treePhoto(photoMsg),/уже было/)
assert.equal((await wish(42,{action:'claim'})).success,false)
assert.equal((await wish(7,{action:'add',slug:dec.body.slug,text:'а'.repeat(501),shape:1})).success,false)
assert.equal((await wish(7,{action:'add',slug:dec.body.slug,text:'а'.repeat(500),shape:1})).success,true)
const join=(id,offset)=>wish(id,{action:'santaJoin',offset,text:'Счастья '+id})
await Promise.all([join(7,-180),join(42,0)])
assert.equal((await wish(7,{action:'santa'})).text,undefined)
Date.now=()=>Date.UTC(2026,11,31,21)
assert.equal((await wish(7,{action:'santa'})).text,'Счастья 42')
assert.equal((await wish(42,{action:'santa'})).text,undefined)
assert.equal((await join(100,0)).success,false)
await wish(7,{action:'santaReact',reaction:'Спасибо'})
const notifySanta=(await import('../tgcloud/tasks/santa.js')).default
let notices=0
api.sendMessage=async()=>notices++
await Promise.all([1,2].map(()=>notifySanta({id:7,year:2027})))
assert.equal(notices,1)
Date.now=()=>Date.UTC(2027,0,1)
assert.equal((await wish(42,{action:'santa'})).reaction,'Спасибо')
Date.now=clock
console.log('OK: unique likes, word, bonus, photo, 500 chars, anonymous exchange and midnight notification')
const adminMessage=(await import('../tgcloud/handlers/message.js')).default
const replies=[]
api.sendMessage=async result=>replies.push(result)
const command=(id,type='private')=>adminMessage({from:{id},chat:{type},text:'/admin'})
await put('users',601,{tg_id:601,is_admin:true})
await put('users',602,{tg_id:602,is_admin:true,is_banned:true})
await command(601,'group')
assert.equal(replies.length,0)
for(const id of [602,603]){
  await command(id)
  assert.equal(replies.pop().text,'Нет доступа')
}
await command(601)
assert.equal(replies.pop().reply_markup.inline_keyboard[0][0].web_app.url,'https://app8657056616.tgcloud.ai/?admin=1')
assert.equal((await req('admin/users-list',{},601)).status,200)
console.log('OK: /admin roles, private chat, app URL and admin list')
