import {treePhoto} from '../lib/holiday.js'
import {api} from 'sdk'
import {payment} from '../lib/commerce.js'
import {get,put,list} from '../lib/store.js'
import {setting} from '../lib/account.js'
export default async function handle(message){
  if(message.successful_payment||message.refunded_payment)return payment(message)
  const id=message.from?.id
  if(!id||message.chat?.type!=='private')return
  if(message.photo?.length&&/^#(?:ё|е)лка$/iu.test(message.caption?.trim()||'')){
    return api.sendMessage({chat_id:id,text:await treePhoto(message)})
  }
  if(!message.text)return
  const [cmd,arg]=message.text.trim().split(/\s+/)
  if(cmd==='/start'&&/^ref_\d+$/.test(arg)&&!await get('users',id))await put('starts',id,{code:arg})
  const send=(text,extra={})=>api.sendMessage({chat_id:id,text,...extra})
  if(cmd==='/start'&&/^tree_[a-f0-9]{24}$/.test(arg)&&await get('trees',arg.slice(5)))return send('Собери пожелания от друзей',{reply_markup:{inline_keyboard:[[{text:'Открыть ёлку желаний',web_app:{url:'https://app8657056616.tgcloud.ai/?tree='+arg.slice(5)}}]]}})
  if(cmd==='/support'||cmd==='/paysupport'){
    const contact=await setting('support')
    if(contact)return send('Поддержка · '+contact)
    await put('support',id+':'+message.message_id,{tg_id:id,text:message.text,created_at:new Date().toISOString()})
    return send('Обращение сохранено. Чтобы добавить подробности, напиши /support и свой вопрос одним сообщением.')
  }
  if(cmd==='/terms')return send(await setting('terms')||'Перед покупкой уточни условия через /support.')
  if(cmd==='/privacy')return send('Фото для примерки передаются в FAL. Для вопросов о данных напиши /support.')
  if(cmd==='/admin'||cmd.toLowerCase()==='/admin@gfstyleroom_bot'){
    const owner=await get('users',id)
    if(owner?.is_admin!==true||owner.is_banned)return send('Нет доступа')
    const tickets=await list('support')
    const summary='GF Style Room · Управление\nПользователей '+(await list('users')).length+' · Обращений '+tickets.length
    const recent=tickets.slice(-5).map(x=>x.tg_id+' '+String(x.text||'').slice(0,200))
    return send([summary,...recent].join('\n'),{reply_markup:{inline_keyboard:[[
      {text:'Открыть админку',web_app:{url:'https://app8657056616.tgcloud.ai/?admin=1'}}
    ]]}})
  }
  const link=await setting('app_url')
  return send('ИИ Примерочная · Открой мини-приложение, выбери образ и загрузи фото.',link?{reply_markup:{inline_keyboard:[[{text:'Открыть примерочную',web_app:{url:link}}]]}}:{})
}
