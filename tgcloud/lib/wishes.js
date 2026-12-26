import {game,santa} from './holiday.js'
import {api,db} from 'sdk'
import {get,atomic} from './store.js'

const fail=error=>({success:false,error})
function newYear(now,december=false){
  const y=new Date(now+3*3600000).getUTCFullYear()
  if(december){
    const christmas=Date.UTC(y,11,25)-3*3600000
    return christmas>now?christmas:Date.UTC(y+1,11,25)-3*3600000
  }
  return Date.UTC(y+1,0,1)-3*3600000
}
const base='https://app8657056616.tgcloud.ai/'
const link=slug=>'https://t.me/GFstyleroom_bot?start=tree_'+slug
export async function wishes({user,body:b,method}){
  if(method!=='POST')return fail('Неверный запрос')
  const id=user.id,now=Date.now()
  if(b.action==='santa'||b.action==='santaReact')return santa(id,b)
  if(b.action==='santaJoin'||b.action==='add'){
    const text=typeof b.text==='string'?b.text.trim().replace(/\s+/g,' '):''
    if(!text||text.length>500||/https?:|www\.|t\.me\/|@|\d(?:[ -]*\d){6}|[\u0000-\u001f\u202a-\u202e]|(?:хуй|бляд|пизд|убью)/iu.test(text))return fail('Оставь короткое пожелание без ссылок, контактов и грубостей')
    if(b.action==='santaJoin')return santa(id,b,text)
    b={...b,text}
  }
  if(b.action==='create'){
    const {slug}=await db.get('SELECT lower(hex(randomblob(12))) AS slug')
    await atomic(async tx=>{
      if(await tx.get('mytree',id))return
      if(await tx.get('trees',slug))throw Error('Collision')
      await tx.put('trees',slug,{owner:id,count:0,open:b.seal===true?newYear(now,b.date==="dec"):0})
      await tx.put('mytree',id,slug)
    })
  }
  const slug=b.action==='create'||!b.slug?await get('mytree',id):b.slug
  if(!slug)return {success:true,empty:true}
  if(typeof slug!=='string'||!/^[a-f0-9]{24}$/.test(slug))return fail('Проверь ссылку')
  const tree=await get('trees',slug)
  if(!tree)return fail('Ёлка не найдена')
  const mine=tree.owner===id
  if(['like','claim','game'].includes(b.action))return game(id,slug,b.action)
  if(b.action==='share'){
    if(!mine)return fail('Поделиться может владелец')
    const photo=base+'wish-card.jpg'
    const result=await api.savePreparedInlineMessage({user_id:id,allow_user_chats:true,allow_group_chats:true,allow_channel_chats:true,result:{
      type:'photo',id:slug,photo_url:photo,thumbnail_url:photo,caption:'Тебя приглашают на ёлку желаний · GF Style Room',
      reply_markup:{inline_keyboard:[[{text:'Открыть ёлку',url:link(slug)}]]}
    }})
    return {success:true,prepared:result.id}
  }
  if(b.action==='add'){
    const text=b.text
    if(!Number.isInteger(b.shape)||b.shape<0||b.shape>5)return fail('Выбери игрушку')
    const n=await atomic(async tx=>{
      const key=slug+':'+id
      const old=await tx.get('hung',key)
      if(old)return old
      const current=await tx.get('trees',slug)
      const n=++current.count
      const open=current.open>now?current.open:b.seal===true?newYear(now,b.date==="dec"):0
      await tx.put('toys',slug+':'+n,{text,shape:b.shape,author:id,name:b.anonymous===true?null:String(user.first_name||'Друг').slice(0,48),open})
      await tx.put('hung',key,n)
      await tx.put('trees',slug,current)
      return n
    })
    return {success:true,n}
  }
  if(b.action==='report'){
    if(!mine||!Number.isInteger(b.n)||b.n<1||b.n>tree.count)return fail('Нет доступа')
    const key=slug+':'+b.n
    return atomic(async tx=>{
      const toy=await tx.get('toys',key)
      if(!toy||toy.open>now)return fail('Пожелание закрыто')
      if(!toy.hidden){
        await tx.put('toys',key,{...toy,hidden:true})
        await tx.put('support','wish:'+key,{tg_id:id,text:'Жалоба на пожелание '+key+': '+toy.text,created_at:new Date().toISOString()})
      }
      return {success:true}
    })
  }
  const own=await get('hung',slug+':'+id)
  const page=Math.min(Math.max(0,Number.isSafeInteger(b.page)?b.page:0),Math.max(0,Math.ceil(tree.count/12)-1))
  const toys=[]
  for(let n=page*12+1;n<=Math.min(tree.count,page*12+12);n++){
    const t=await get('toys',slug+':'+n)
    const locked=t.open>now
    const visible=!t.hidden&&!locked&&(mine||own===n)
    toys.push({n,shape:t.shape,locked,open:t.open,hidden:!!t.hidden,...(visible?{text:t.text,name:t.name}:{})})
  }
  return {success:true,slug,mine,own,now,page,count:tree.count,friends:tree.count-(await get('hung',slug+':'+tree.owner)?1:0),open:tree.open,link:link(slug),toys}
}
