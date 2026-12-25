import {peekToken} from './node_modules/@tgcloud/cli/src/core/credentials.js'
import {runFunction} from './node_modules/@tgcloud/cli/src/api/endpoints.js'
const token=peekToken()
const base='https://raw.githubusercontent.com/nemakak/gf-backend/e1e1fe5658e0c59877ac88142dbb1d47cfecfe05/tgcloud/'
const files=['schema','endpoints/api','handlers/message','handlers/pre_checkout_query','tasks/tryon',...'account clothes clothesProducts clothesTryon commerce commerceBonus commercePlans rewards store'.split(' ').map(n=>'lib/'+n)]
let step='CLI'
try{
 if(!token)throw Error()
 step='GitHub'
 const sources=Object.fromEntries(await Promise.all(files.map(async name=>{
   const r=await fetch(base+name+'.js',{redirect:'error'})
   if(!r.ok)throw Error()
   return [name,await r.text()]
 })))
 step='Telegram'
 const key='tasks/probe'
 sources[key]=`import {api,db} from 'sdk'
 import endpoint from '../endpoints/api.js'
 import message from '../handlers/message.js'
 import checkout from '../handlers/pre_checkout_query.js'
 import task from './tryon.js'
 export default async function(){
 const bot=await api.getMe()
 const row=await db.get("SELECT json_extract(:v,'$.is_active') AS active",{':v':'{"is_active":true}'})
 const res=await endpoint({}, {})
 return bot.username.toLowerCase()==='gfstyleroom_bot'&&row.active===1&&res.status===401&&[message,checkout,task].every(x=>typeof x==='function')?'OK':'CHECK'
 }`
 const r=await runFunction(token,key,sources,{},{})
 console.log(r.result==='OK'?'OK: Telegram, SQL, API, handlers':'Проверка не пройдена')
}catch(e){console.log('Остановка:',step,Number(e.status)||'')}
