import {readFileSync} from 'node:fs'
import {run} from './cloud.mjs'
try {
  const key=readFileSync(0,'utf8').trim()
  if(!/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(key)||key.length<24||key.length>512)throw Error()
  const check="import {api,kv} from 'sdk';export default async function(){return (await api.getMe()).username.toLowerCase()==='gfstyleroom_bot'&&!await kv.get('FAL_KEY')}"
  if(await run(check)!==true)throw Error()
  const ok=await run(`import {api,kv} from 'sdk'
    export default async function({key}){
      if((await api.getMe()).username.toLowerCase()!=='gfstyleroom_bot'||await kv.get('FAL_KEY'))return false
      await kv.set('FAL_KEY',key)
      return await kv.get('FAL_KEY')===key
    }`,{key})
  if(ok!==true)throw Error()
  console.log('Ключ сохранён в Telegram. Платная примерка не запускалась.')
}catch{
  console.error('Ключ не подтверждён. Проверь формат, подключение и наличие ключа в Telegram.')
  process.exitCode=1
}
