import {api} from 'sdk'
import {atomic} from '../lib/store.js'
export default async function({id,year}){
  const key=year+':'+id
  const send=await atomic(async tx=>{
    const entry=await tx.get('santa',key)
    if(!entry||entry.notified||entry.at>Date.now()||entry.next===key)return false
    if((await tx.get('users',id))?.is_banned)return false
    await tx.put('santa',key,{...entry,notified:true})
    return true
  })
  if(send)await api.sendMessage({chat_id:id,text:'С Новым годом! Тебе пришло анонимное поздравление. Открой «Ёлка желаний» → «Тайный Санта».',reply_markup:{inline_keyboard:[[{text:'Открыть поздравление',web_app:{url:'https://app8657056616.tgcloud.ai/?santa=1'}}]]}})
}
