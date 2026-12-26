import {readFileSync} from 'node:fs'
import https from 'node:https'
import {neon,neonConfig} from '@neondatabase/serverless'
import {convert,remote,tables,retained,settings} from './records.mjs'
import {run} from './cloud.mjs'
import {getFiles} from './node_modules/@tgcloud/cli/src/api/endpoints.js'
import {peekToken} from './node_modules/@tgcloud/cli/src/core/credentials.js'

// Use a dedicated HTTP/1.1 client for read-only Neon queries. Never redirect.
neonConfig.fetchFunction=async (target,options)=>{
  if(String(target)!=='https://api.c-5.eu-central-1.aws.neon.tech/sql'||options.method!=='POST')throw Error('Unexpected endpoint')
  const headers=new Headers(options.headers)
  if(headers.get('Neon-Batch-Read-Only')!=='true')throw Error('Expected read-only transaction')
  headers.set('content-type','application/json')
  headers.set('content-length',String(Buffer.byteLength(options.body)))
  return new Promise((resolve,reject)=>{
    const req=https.request(target,{method:'POST',agent:false,ALPNProtocols:['http/1.1'],headers:Object.fromEntries(headers),signal:AbortSignal.timeout(60000)},res=>{
      const chunks=[]
      res.on('data',x=>chunks.push(x))
      res.on('error',reject)
      res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode})))
    })
    req.on('error',reject)
    req.end(options.body)
  })
}
let step='Адрес Neon'
try{
  const url=new URL(readFileSync(0,'utf8').trim())
  const host='ep-orange-math-b1k4os4l.c-5.eu-central-1.aws.neon.tech'
  if(!['postgres:','postgresql:'].includes(url.protocol)||url.hostname.replace('-pooler.','.')!==host||url.pathname!=='/neondb'||!url.password)throw Error()
  if(process.env.TG_CLOUD_API_URL||process.env.TGCLOUD_DEBUG||process.env.TGCLOUD_TOKEN)throw Error()
  step='Проверка Telegram'
  const first=await getFiles(peekToken())
  if(first.revision!==2||Object.keys(first.canonical_modules).some(k=>k!=='schema'&&!k.startsWith('lib/')))throw Error()
  const check=`import {api,db} from 'sdk'
  export default async function(){
    if((await api.getMe()).username.toLowerCase()!=='gfstyleroom_bot')throw Error()
    return await db.all('SELECT bucket,count(*) n,max(revision) v FROM records GROUP BY bucket')
  }`
  const before=await run(check)
  if(!Array.isArray(before)||before.some(x=>x.v!==1))throw Error()
  step='Чтение Neon'
  url.hostname=host
  url.search=''
  url.hash=''
  url.port=''
  const sql=neon(url.href)
  const batch=queries=>sql.transaction(queries.map(q=>sql.query(q)),{readOnly:true,isolationLevel:'RepeatableRead'})
  const manifest="SELECT count(*)::int AS n, md5(string_agg(row_to_json(p)::text,'' ORDER BY id)) AS tag FROM public.products p"
  const other=tables.filter(t=>t!=='products')
  const [inventory,signature,...snapshot]=await batch([
    "select tablename from pg_tables where schemaname='public'",manifest,
    ...other.map(name=>'SELECT * FROM public."'+name+'"')
  ])
  const products=[]
  let size=150
  while(products.length<signature[0].n){
    step='Чтение каталога '+products.length
    let page
    try{
      ;[page]=await batch(['SELECT * FROM public.products ORDER BY id LIMIT '+size+' OFFSET '+products.length])
    }catch(error){
      if(size<=20)throw error
      size=Math.max(20,Math.floor(size/2))
      continue
    }
    if(!page.length)throw Error('Catalog changed')
    products.push(...page)
  }
  step='Сверка каталога'
  const [end]=await batch([manifest])
  if(products.length!==signature[0].n||end[0].tag!==signature[0].tag)throw Error('Catalog changed')
  snapshot.splice(tables.indexOf('products'),0,products)
  const available=inventory.map(x=>x.tablename)
  if(available.some(t=>!tables.includes(t)&&!retained.includes(t))||tables.some(t=>!available.includes(t)))throw Error()
  const all=new Map(),counts=new Map()
  for(const name of tables){
    step='Проверка '+name
    const rows=snapshot[tables.indexOf(name)]
    for(const row of rows){
      if(name==='app_settings'&&!settings.includes(row.key))throw Error()
      const item=convert(name,row)
      if(!item.value||all.has(item.id)||Buffer.byteLength(item.value)>45000)throw Error()
      all.set(item.id,item)
      counts.set(item.bucket,(counts.get(item.bucket)||0)+1)
    }
  }
  if(!counts.get('users')||!counts.get('products'))throw Error()
  console.log('Снимок Neon подготовлен. Записей',all.size)
  const pending=[...all.values()]
  let sent=0
  while(pending.length){
    const batch=pending.splice(0,20)
    step='Telegram, сверено '+sent
    let result
    for(let i=0;i<3;i++){
      try{result=await run(remote,{rows:batch});break}
      catch(e){if(i===2)throw e;await new Promise(r=>setTimeout(r,1500))}
    }
    if(result!==batch.length)throw Error()
    sent+=result
    if(sent%400===0)console.log('Сверено',sent)
  }
  step='Итоговая сверка'
  const after=await run(check)
  if(after.length!==counts.size||after.some(x=>x.v!==1||counts.get(x.bucket)!==Number(x.n)))throw Error()
  console.log('Сверено с копией Neon',sent,'Пользователей',counts.get('users'),'Товаров',counts.get('products'),'Платежей',counts.get('payments'))
  console.log('Копия готова. Бот не переключён.')
}catch(e){
  console.error('Код',/^[A-Z0-9_]{3,30}$/.test(e.code||e.cause?.code||'')?(e.code||e.cause.code):e.name)
  console.error('Остановка. Этап — '+step+'. Не переключай бота.')
  process.exitCode=1
}
