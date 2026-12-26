import {kv} from 'sdk'
import {wishes} from '../lib/wishes.js'
import {get} from '../lib/store.js'
import {account,admin,auth,setting} from '../lib/account.js'
import {rewards} from '../lib/rewards.js'
import {commerce} from '../lib/commerce.js'
import {clothes} from '../lib/clothes.js'
const fail=(status,error)=>({status,body:{success:false,error}})
export default async function endpoint(input,ctx){
  const user=ctx?.initData?.user
  if(!Number.isSafeInteger(user?.id)||user.id<=0)return fail(401,'Открой приложение в Telegram')
  try{
    const [path,qs='']=String(input?.path||'').split('?')
    const method=input?.method,body=input?.body||{}
    if(!path.startsWith('/api/')||!['GET','POST'].includes(method))return fail(400,'Некорректный запрос')
    const minute=Math.floor(Date.now()/60000)
    const hits=await kv.incr('api:'+user.id+':'+minute,1,{ttl:120})
    if(!Number.isSafeInteger(hits)||hits>120)return fail(429,'Слишком много запросов. Подожди минуту')
    const query=Object.create(null)
    for(const pair of qs.split('&')){
      const [k,v='']=pair.split('=')
      if(k)query[decodeURIComponent(k)]=decodeURIComponent(v.replace(/\+/g,' '))
    }
    const u=await get('users',user.id)
    if(u?.is_banned)return {status:403,body:{error:'Banned',reason:u.ban_reason}}
    const maintenance=await setting('maintenance')==='true'
    if(path==='/api/settings')return {status:200,body:{success:true,maintenance,maintenance_text:await setting('maintenance_text')||'Технические работы'}}
    if(maintenance&&!u?.is_admin)return fail(503,'Технические работы')
    if(path==='/api/auth')return {status:200,body:await auth(user,ctx.initData.start_param)}
    if(!u)return fail(401,'Открой приложение заново')
    const privileged=path.startsWith('/api/admin/')
    if(privileged&&u.is_admin!==true)return fail(403,'Недостаточно прав')
    const args={path,method,query,body,user}
    if(path==='/api/wishes')return {status:200,body:await wishes(args)}
    for(const fn of privileged?[admin,commerce]:[account,rewards,commerce,clothes]){
      const data=await fn(args)
      if(data!==undefined)return {status:data?.error?400:200,body:data}
    }
    return fail(404,'Функция недоступна')
  }catch{return fail(500,'Ошибка сервера. Повтори позже')}
}
