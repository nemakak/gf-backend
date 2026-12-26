import {readFileSync} from 'node:fs'
import {run} from './cloud.mjs'
import {peekToken} from './node_modules/@tgcloud/cli/src/core/credentials.js'
import {getWebhook,getFiles} from './node_modules/@tgcloud/cli/src/api/endpoints.js'

const url='https://app8657056616.tgcloud.ai/'
const token=peekToken()
const required=['handlers/message','handlers/pre_checkout_query','tasks/tryon','endpoints/api','lib/wishes']
const code=`import {api,db,kv} from 'sdk'
export default async function({url,apply}){
  if((await api.getMe()).username.toLowerCase()!=='gfstyleroom_bot'||!await kv.get('FAL_KEY'))return false
  const get=async id=>JSON.parse((await db.get('SELECT value FROM records WHERE id=:id',{':id':id}))?.value||'null')
  if((await get('settings:maintenance'))?.value==='true')return false
  const menu=await api.getChatMenuButton({})
  if(![url,'https://gf-front-eep8.vercel.app/?v=2','https://gf-front-eep8.vercel.app','https://gf-front-eep8.vercel.app/'].includes(menu.web_app?.url))return false
  const owner=(await db.all("SELECT value FROM records WHERE bucket='users'")).map(x=>JSON.parse(x.value)).find(x=>x.is_admin&&x.username==='nemakak')
  if(!owner)return false
  const chat_id=Number(owner.tg_id)
  const personal=await api.getChatMenuButton({chat_id})
  if(personal.type!=='default'&&personal.web_app?.url!==url)return false
  const previous=await get('settings:app_url')
  if(previous&&previous.value!==url)return false
  if(!apply)return true
  if(!previous)await db.run("INSERT INTO records(id,bucket,value,revision) VALUES('settings:app_url','settings',:v,1) ON CONFLICT(id) DO NOTHING",{':v':JSON.stringify({key:'app_url',value:url})})
  if((await get('settings:app_url'))?.value!==url)return false
  if(menu.web_app.url!==url)await api.setChatMenuButton({menu_button:{type:'web_app',text:'Style Room',web_app:{url}}})
  if(personal.type!=='default')await api.setChatMenuButton({chat_id,menu_button:{type:'default'}})
  return (await api.getChatMenuButton({})).web_app?.url===url&&(await api.getChatMenuButton({chat_id})).type==='default'
}`
try{
  if(!token||process.env.TG_CLOUD_API_URL||process.env.TGCLOUD_DEBUG)throw Error()
  const files=await getFiles(token)
  if(!required.every(k=>Object.hasOwn(files.canonical_modules,k))||files.canonical_modules['endpoints/configure'])throw Error()
  if(JSON.stringify(files.canonical_modules['endpoints/api']).includes('GF_RELEASE_LIVE'))throw Error()
  const w=await getWebhook(token)
  if(!w.url||!w.in_sync||!['message','pre_checkout_query'].every(t=>w.allowed_updates?.includes(t)))throw Error()
  const asset=readFileSync('dist/index.html','utf8').match(/\/assets\/index-[\w-]+\.js/)?.[0]
  if(!asset||!(await (await fetch(url)).text()).includes(asset))throw Error()
  if(!await run(code,{url,apply:false}))throw Error()
  if(process.argv[2]==='--apply'){
    if(!await run(code,{url,apply:true}))throw Error()
    console.log('Общее меню проверено. Личное меню сброшено.')
  }else console.log('Проверка меню пройдена. Изменений нет.')
}catch{console.error('Не удалось подтвердить готовность меню. Проверь версию, обработчики и адреса.');process.exitCode=1}
