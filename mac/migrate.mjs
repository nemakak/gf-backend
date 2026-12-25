import pg from 'pg'
import {readFileSync} from 'node:fs'
import {convert,remote,tables,retained,settings} from './records.mjs'
import {run} from './cloud.mjs'
const apply=process.argv[2]==='--import-frozen-snapshot'
const client=new pg.Client({connectionString:readFileSync(0,'utf8').trim()})
let stage='Neon'
try{
  await client.connect()
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  const available=(await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows.map(x=>x.tablename)
  const unknown=available.filter(t=>!tables.includes(t))
  console.log('Не входят в перенос',unknown)
  const batches=[]
  let skipped=0,review=0
  for(const name of tables.filter(t=>available.includes(t))){
    stage=name
    const keys=new Set()
    let batch=[]
    await client.query('DECLARE cur CURSOR FOR SELECT * FROM public."'+name+'"')
    for(;;){
      const {rows}=await client.query('FETCH 200 FROM cur')
      if(!rows.length)break
      for(const row of rows){
        if(name==='app_settings'&&!settings.includes(row.key)){skipped++;continue}
        if(name==='gifts'&&!row.claimed&&!row.charge_id)review++
        const record=convert(name,row)
        if(keys.has(record.id)||Buffer.byteLength(record.value)>48000)throw Error()
        keys.add(record.id)
        if(batch.length>=40||Buffer.byteLength(JSON.stringify([...batch,record]))>56000){if(batch.length)batches.push(batch);batch=[]}
        batch.push(record)
      }
    }
    await client.query('CLOSE cur')
    if(batch.length)batches.push(batch)
    console.log(name,keys.size)
  }
  await client.query('COMMIT')
  console.log('Подарков для ручной сверки',review,'Пропущено настроек',skipped)
  if(apply){
    stage='Сверка таблиц'
    if(skipped||unknown.some(t=>!retained.includes(t))||!['users','products','payments','subscriptions','bonus_transactions'].every(t=>available.includes(t)))throw Error()
    stage='Telegram'
    for(const rows of batches)if(await run(remote,{rows})!==rows.length)throw Error()
    console.log('Все отправленные строки сверены')
  }else console.log('Только проверка. Ничего не отправлено.')
}catch{console.error('Остановка на этапе',stage,'Проверь схему, ключи и доступ. Не переключай бота.');process.exitCode=1}
finally{await client.end()}
