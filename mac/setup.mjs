import {check,run} from './cloud.mjs'
import {readFileSync} from 'node:fs'
try{
  if(process.argv[2]==='check')await check()
  else if(process.argv[2]==='configure'){
    const [url,key]=readFileSync(0,'utf8').split('\n')
    if(!/^https:\/\/app\d+\.tgcloud\.ai\/?$/.test(url))throw Error()
    const result=await run(`import {api,db,kv} from 'sdk'
      export default async function({url,key}){
        if((await api.getMe()).username.toLowerCase()==='gfstyleroom_bot')throw Error()
        await db.run("INSERT INTO records(id,bucket,value,revision) VALUES('settings:bot_name','settings',:v,1) ON CONFLICT(id) DO NOTHING",{':v':JSON.stringify({key:'bot_name',value:(await api.getMe()).username})})
        if(key)await kv.set('FAL_KEY',key)
        await db.run("INSERT INTO records(id,bucket,value,revision) VALUES('settings:app_url','settings',:v,1) ON CONFLICT(id) DO UPDATE SET value=excluded.value,revision=records.revision+1",{':v':JSON.stringify({key:'app_url',value:url})})
        return 'ok'
      }`,{url,key})
    if(result!=='ok')throw Error()
  }else throw Error()
}catch{console.error('Не удалось выполнить настройку. Проверь авторизацию Telegram и адрес Mini App.');process.exitCode=1}
