import {tasks} from 'sdk'
import {atomic,get} from './store.js'
import {credit} from './rewards.js'

const fail=error=>({success:false,error})
const today=()=>new Date(Date.now()+10800000).toISOString().slice(0,10)
const progress=async(tx,slug,t)=>{
  const friends=t.count-(await tx.get('hung',slug+':'+t.owner)?1:0)
  return Math.min(4,friends+(t.photos||0))
}
export async function treePhoto(message){
  const id=message.from.id,slug=await get('mytree',id)
  if(!slug)return 'Сначала создай ёлку в приложении.'
  const photo=message.photo[message.photo.length-1]?.file_unique_id
  if(!photo||message.forward_origin)return 'Пришли своё фото с подписью #ёлка.'
  return atomic(async tx=>{
    const t=await tx.get('trees',slug)
    if(!t||t.owner!==id||(await tx.get('users',id))?.is_banned)return 'Недоступно'
    const n=await progress(tx,slug,t)
    if(n===4)return 'Слово уже собрано!'
    if(t.day===today())return 'Сегодня фото уже зачтено.'
    const key=slug+':'+photo
    if(await tx.get('tree_photos',key))return 'Это фото уже было. Пришли новое.'
    await tx.put('tree_photos',key,true)
    await tx.put('trees',slug,{...t,photos:(t.photos||0)+1,day:today()})
    return 'Получена буква «'+'ЁЛКА'[n]+'» · '+(n+1)+'/4'
  })
}
export async function game(id,slug,action){
  return atomic(async tx=>{
    const t=await tx.get('trees',slug)
    const key=slug+':'+id
    const liked=!!await tx.get('tree_likes',key)
    if(action==='like'&&id!==t.owner&&!liked){
      t.likes=(t.likes||0)+1
      await tx.put('tree_likes',key,true)
      await tx.put('trees',slug,t)
    }
    const letters=await progress(tx,slug,t)
    if(action==='claim'&&!t.claimed){
      if(t.owner!==id||letters<4)return fail('Сначала собери слово на своей ёлке')
      const u=await tx.get('users',id)
      if(!u||u.is_banned)return fail('Недоступно')
      await credit(tx,u,'tree:'+slug,'tree',2)
      t.claimed=true
      await tx.put('trees',slug,t)
    }
    return {success:true,likes:t.likes||0,liked:liked||action==='like',letters,claimed:!!t.claimed,photoToday:t.day===today()}
  })
}

// Insert each participant at a random point in a circular exchange.
// Freeze all links before the earliest local midnight (UTC+14).
export async function santa(id,b,text){
  const now=Date.now(),date=new Date(now)
  const year=date.getUTCFullYear()+Number(date.getUTCMonth()>=6)
  const key=year+':'+id,jan=Date.UTC(year,0,1),cutoff=jan-14*3600000
  if(b.action==='santaJoin'){
    if(now>=cutoff)return fail('Приём поздравлений завершён')
    if(!text||!Number.isInteger(b.offset)||b.offset< -840||b.offset>720)return fail('Проверь поздравление и часовой пояс')
    const at=jan+b.offset*60000
    const joined=await atomic(async tx=>{
      if(await tx.get('santa',key))return false
      const count=await tx.get('santa_count',year)||0
      let next=key
      if(count){
        const prev=await tx.get('santa_index',year+':'+Math.floor(Math.random()*count))
        const peer=await tx.get('santa',prev)
        next=peer.next
        await tx.put('santa',prev,{...peer,next:key})
      }
      await tx.put('santa_index',year+':'+count,key)
      await tx.put('santa_count',year,count+1)
      await tx.put('santa',key,{text,at,next})
      return true
    })
    if(joined)try{await tasks.enqueue('santa',{id,year},{at:at/1000})}catch{return {success:true,joined:true,at,manual:true}}
  }
  const self=await get('santa',key)
  if(!self)return {success:true,joined:false,cutoff,year,closed:now>=cutoff}
  const out={success:true,joined:true,at:self.at,reaction:self.reaction}
  if(now<self.at)return out
  if(self.next===key)return {...out,alone:true}
  if(b.action==='santaReact'&&['Спасибо','Взаимно','С праздником'].includes(b.reaction)){
    await atomic(async tx=>{
      const sender=await tx.get('santa',self.next)
      if(!sender.reaction)await tx.put('santa',self.next,{...sender,reaction:b.reaction})
    })
  }
  const sender=await get('santa',self.next)
  return {...out,text:sender.text,sent:sender.reaction}
}
