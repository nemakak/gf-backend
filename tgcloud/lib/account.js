import {atomic, get, list, put} from './store.js'
import {info} from './rewards.js'
export const setting=async key=>(await get('settings',key))?.value
export async function auth(user,start){
  const id=user.id
  const result=await atomic(async tx=>{
    const old=await tx.get('users',id)
    if(old?.is_banned)return {error:'Banned',reason:old.ban_reason}
    const code=start||(await tx.get('starts',id))?.code||''
    const ref=Number(String(code).match(/(?:^|_)ref_(\d+)(?:_|$)/)?.[1])
    const created_at=new Date().toISOString()
    const u=old||{tg_id:id,balance:1,own_tries:0,bonus_balance:0,sub_active:false,free_trial_used:true,created_at,src:String(code).match(/(?:^|_)s([a-z]{2,8})(?:_|$)/)?.[1]||null}
    if(!old&&ref&&ref!==id&&(await tx.get('users',ref))&&!await tx.get('referrals',id)){
      u.ref_by=ref
      await tx.put('referrals',id,{invited_id:id,referrer_id:ref,status:'pending',created_at,source:'app'})
    }
    Object.assign(u,{first_name:user.first_name||null,username:user.username||null,photo_url:user.photo_url||null,last_active:created_at})
    await tx.put('users',id,u)
    const msg=await setting('one_time_message')
    const show=!!msg&&!await tx.get('one_time_shown',id)
    if(show)await tx.put('one_time_shown',id,{tg_id:id,shown_at:created_at})
    return {success:true,user:u,is_new_user:!old,first_free_tries:old?0:1,one_time_message:show?msg:null}
  })
  if(result.success)result.referral=await info(id)
  return result
}
export async function account({path,body,user}){
  if(path==='/api/achievements'){
    const owned=new Set((await list('achievements')).filter(a=>+a.user_id===user.id).map(a=>a.code))
    return {success:true,items:Object.entries(ACHIEVEMENTS).map(([code,a])=>({code,...a,earned:owned.has(code)}))}
  }
  const id=user.id
  if(path==='/api/banner')return {success:true,banner:(await list('banners')).filter(b=>b.enabled).sort((a,b)=>b.id-a.id)[0]||null}
  if(path==='/api/idea'){
    const text=String(body.text||'').trim().slice(0,2000)
    if(!text)return {error:'Пустое сообщение'}
    await put('ideas',id+':'+Date.now(),{text,tg_id:id,created_at:new Date().toISOString()})
    return {success:true}
  }
  if(!['/api/onboarded','/api/save-personalization','/api/redeem-promo'].includes(path))return
  return atomic(async tx=>{
    const u=await tx.get('users',id)
    const response={success:true}
    if(path.endsWith('/onboarded'))u.onboarded=true
    else if(path.endsWith('/save-personalization')){
      u.personalized=true
      u.personalization=body.answers||{}
    }else{
      const code=String(body.code||'').trim().toUpperCase()
      const p=code&&await tx.get('promo_codes',code)
      if(!p?.is_active||Date.parse(p.expires_at)<=Date.now()||+p.used_count>=+p.max_uses||await tx.get('promo_uses',code+':'+id))return {error:'Промокод недоступен'}
      if(['start','blogger'].includes(p.category)){
        if(u.starter_used)return {error:'Стартовый бонус уже получен'}
        for(const x of await tx.list('promo_uses'))if(+x.tg_id===id&&['start','blogger'].includes((await tx.get('promo_codes',x.code))?.category))return {error:'Стартовый бонус уже получен'}
        u.starter_used=true
      }
      if(p.unlimited)u.unlimited_until=new Date(Date.now()+86400000).toISOString()
      else u.balance=Number(u.balance)+Number(p.tries)
      await tx.put('promo_codes',code,{...p,used_count:+p.used_count+1})
      await tx.put('promo_uses',code+':'+id,{code,tg_id:id})
      Object.assign(response,{tries:p.unlimited?0:p.tries,unlimited:!!p.unlimited})
    }
    await tx.put('users',id,u)
    return response
  })
}
export async function admin({path,body:b}){
  if(path==='/api/admin/users-list'){
    const term=String(b.query||'').toLowerCase().replace(/^@/,'')
    return {success:true,users:(await list('users')).filter(u=>[u.tg_id,u.username,u.first_name].some(x=>String(x||'').toLowerCase().includes(term))).slice(0,Math.min(+b.limit||50,100))}
  }
  if(path==='/api/admin/banner/update'){
    const {title,subtitle,sub_id,bg_from,bg_to,emoji,enabled}=b
    const id=Math.max(1,...(await list('banners')).map(x=>+x.id))
    await put('banners',id,{id,title,subtitle,sub_id,bg_from,bg_to,emoji,enabled:!!enabled})
    return {success:true}
  }
  if(path==='/api/admin/products/list')return {success:true,items:(await list('products')).filter(p=>!b.category||b.category==='all'||p.category===b.category).sort((a,b)=>Number(b.is_pinned)-Number(a.is_pinned)||b.id-a.id).slice(0,500)}
  if(path==='/api/admin/products/rename'){
    const id=Number(b.productId),name=typeof b.newName==='string'?b.newName.trim().slice(0,150):''
    if(!Number.isSafeInteger(id)||id<1||name.length<2)return {error:'Неверное название'}
    return atomic(async tx=>{
      const p=await tx.get('products',id)
      if(!p)return {error:'Товар не найден'}
      await tx.put('products',id,{...p,name,updated_at:new Date().toISOString()})
      return {success:true,name}
    })
  }
  const category=path==='/api/admin/products/clear-category'
  if(category&&(typeof b.category!=='string'||!b.category.trim()||b.category==='all'||!['hide','delete'].includes(b.mode)))return {error:'Выбери раздел и действие'}
  if(!category&&!['/api/admin/products/action','/api/admin/products/bulk-action','/api/admin/products/clear-hidden'].includes(path))return
  const clear=path.endsWith('clear-hidden')
  const matches=p=>category?p.category===b.category&&(b.mode==='delete'||p.is_active===true):p.is_active===false
  const ids=clear||category?(await list('products')).filter(matches).map(p=>p.id):b.ids||[b.productId]
  const action=category?b.mode:clear?'delete':b.action
  if(!Array.isArray(ids)||!['pin','unpin','hide','unhide','delete'].includes(action))return {error:'Неверная операция'}
  let affected=0
  for(let i=0;i<ids.length;i+=40)affected+=await atomic(async tx=>{
    let n=0
    for(const id of ids.slice(i,i+40)){
      const p=await tx.get('products',id)
      if(!p||(clear||category)&&!matches(p))continue
      if(action==='delete')await tx.del('products',id)
      else{
        if(action.endsWith('pin'))p.is_pinned=action==='pin'
        else p.is_active=action==='unhide'
        await tx.put('products',id,p)
      }
      n++
    }
    return n
  })
  return {success:true,affected,deleted:affected,message:'Готово'}
}
const ACHIEVEMENTS = {
  first_tryon:  { emoji: '🥇', name: 'Первая примерка', desc: 'Сделал первую примерку' },
  ten_tryons:   { emoji: '🔟', name: '10 примерок',     desc: 'Сделал 10 примерок' },
  fifty_tryons: { emoji: '💫', name: '50 примерок',     desc: 'Сделал 50 примерок' },
  hundred:      { emoji: '💯', name: '100 примерок',    desc: 'Сделал 100 примерок' },
  first_ref:    { emoji: '👥', name: 'Первый друг',     desc: 'Пригласил первую подругу' },
  three_refs:   { emoji: '🎉', name: '3 подруги',       desc: 'Пригласил 3 подруг' },
  first_pay:    { emoji: '💎', name: 'Первый платёж',   desc: 'Купил попытки' },
  multi_tryon:  { emoji: '🎨', name: 'Мульти-примерка', desc: 'Пример 2-3 вещи сразу' },
  own_product:  { emoji: '📦', name: 'Свой товар',      desc: 'Примерил свой товар' },
};
