import {readFileSync} from 'node:fs'
import pg from 'pg'
import {convert,remote,tables,retained,settings} from './records.mjs'
import {run} from './cloud.mjs'
import {getFiles} from './node_modules/@tgcloud/cli/src/api/endpoints.js'
import {peekToken} from './node_modules/@tgcloud/cli/src/core/credentials.js'

let step='Адрес Neon', client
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
  client=new pg.Client({host,database:'neondb',user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),ssl:{rejectUnauthorized:true},connectionTimeoutMillis:15000})
  await client.connect()
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await client.query("SET LOCAL TIME ZONE 'UTC'")
  const available=(await client.query("select tablename from pg_tables where schemaname='public'")).rows.map(x=>x.tablename)
  if(available.some(t=>!tables.includes(t)&&!retained.includes(t))||tables.some(t=>!available.includes(t)))throw Error()
  const all=new Map(),counts=new Map()
  for(const name of tables){
    step='Проверка '+name
    const {rows}=await client.query('SELECT * FROM public."'+name+'"')
    for(const row of rows){
      if(name==='app_settings'&&!settings.includes(row.key))throw Error()
      const item=convert(name,row)
      if(!item.value||all.has(item.id)||Buffer.byteLength(item.value)>45000)throw Error()
      all.set(item.id,item)
      counts.set(item.bucket,(counts.get(item.bucket)||0)+1)
    }
  }
  await client.query('COMMIT')
  await client.end()
  client=null
  if(!counts.get('users')||!counts.get('products'))throw Error()
  console.log('Снимок Neon подготовлен. Записей',all.size)
  const pending=[...all.values()]
  let sent=0
  while(pending.length){
    const batch=pending.splice(0,20)
    step='Telegram, сверено '+sent
    const result=await run(remote,{rows:batch})
    if(result!==batch.length)throw Error()
    sent+=result
    if(sent%400===0)console.log('Сверено',sent)
  }
  step='Итоговая сверка'
  const after=await run(check)
  if(after.length!==counts.size||after.some(x=>x.v!==1||counts.get(x.bucket)!==Number(x.n)))throw Error()
  console.log('Сверено с копией Neon',sent,'Пользователей',counts.get('users'),'Товаров',counts.get('products'),'Платежей',counts.get('payments'))
  console.log('Копия готова. Бот не переключён.')
}catch{
  console.error('Остановка. Этап — '+step+'. Не переключай бота.')
  process.exitCode=1
}finally{if(client)await client.end().catch(()=>{})}
