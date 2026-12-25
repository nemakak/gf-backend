import {peekToken} from './node_modules/@tgcloud/cli/src/core/credentials.js'
import {getWebhook,getFiles} from './node_modules/@tgcloud/cli/src/api/endpoints.js'
import {run} from './cloud.mjs'
const token=peekToken()
if(!token) { console.log('CLI не подключён'); process.exit(1) }
try {
  const x=await getFiles(token)
  console.log('Версия',x.revision,'Модулей',Object.keys(x.canonical_modules||{}).length)
} catch {console.log('Не удалось проверить версию')}
try {
  const w=await getWebhook(token)
  console.log('Webhook',!w.url?'отсутствует':w.in_sync?'Telegram':new URL(w.url).hostname.endsWith('.onrender.com')?'Render':'другой или не синхронизирован','Очередь',w.pending_update_count??'?', 'Ошибка',!!w.last_error_message)
} catch {console.log('Webhook недоступен для проверки')}
for(const [label,query] of [
  ['Основной бот',"(await api.getMe()).username.toLowerCase()==='gfstyleroom_bot'"],
  ['Таблица records доступна',"(await db.get('SELECT COUNT(*) AS n FROM records')).n>=0"]
]){
  try {
    const ok=await run("import {api,db} from 'sdk'; export default async function(){return "+query+"}")
    console.log(label,ok===true?'да':ok===false?'нет':'нет ответа')
  }catch{console.log(label,'не подтверждено')}
}
