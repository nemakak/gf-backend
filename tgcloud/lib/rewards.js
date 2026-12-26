import {atomic,get,list} from './store.js'
const day=86400000
const msk=t=>new Date(t+10800000).toISOString().slice(0,10)
const now=()=>new Date().toISOString()
const ledger='bonus_transactions'
const own=async id=>(await list(ledger)).filter(x=>String(x.user_id)===String(id)).sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at))
function state(u,rows){
  const today=msk(Date.now()), key='daily:'+u.tg_id+':'+today
  let spent=0,held=0,monthlyEarned=0,converts=0,next=Infinity,expired=0,soon=0
  for(const x of rows){
    if(+x.amount<0)spent-=Number(x.amount)
    if(x.type==='convert'&&Date.parse(x.created_at)>Date.now()-day)converts++
    if(['daily','earn_friend'].includes(x.type)&&msk(Date.parse(x.created_at)).startsWith(today.slice(0,7)))monthlyEarned+=+x.amount
    if(+x.amount>0&&Date.parse(x.available_at)>Date.now()&&!rows.some(y=>y.type==='refund'&&String(y.meta?.refund_of ?? y.ref_id)===String(x.id))){
      held+=+x.amount
      next=Math.min(next,Date.parse(x.available_at))
    }
  }
  for(const x of rows)if(+x.amount>0){
    const left=Math.max(0,+x.amount-spent)
    spent=Math.max(0,spent-x.amount)
    if(Date.parse(x.expires_at)<=Date.now())expired+=left
    else if(Date.parse(x.expires_at)<Date.now()+7*day)soon+=left
  }
  const balance=Number(u.bonus_balance||0),claimedToday=rows.some(x=>x.idempotency_key===key)
  return {success:true,key,expired:Math.min(expired,Math.max(0,balance)),soon,converts,balance,held,available:Math.max(0,balance-held-expired),
    monthlyEarned,monthlyLimit:20,dailyReward:1,friendReward:2,convertCost:10,claimedToday,canClaim:!claimedToday&&monthlyEarned<20,
    nextClaimAt:new Date(Date.parse(today)+day-10800000).toISOString(),nextUnlock:isFinite(next)?new Date(next).toISOString():null}
}
export async function credit(tx,u,key,type,amount,meta={}){
  if(!amount||await tx.get(ledger,key))return
  const created_at=now()
  await tx.put(ledger,key,{id:key,idempotency_key:key,user_id:u.tg_id,amount,meta,type,created_at,available_at:created_at,seen:type!=='earn_friend',expires_at:amount>0?new Date(Date.now()+90*day).toISOString():null})
  u.bonus_balance=Number(u.bonus_balance||0)+amount
  await tx.put('users',u.tg_id,u)
}
export async function confirmReferral(id){
  return atomic(async tx=>{
    const ref=await tx.get('referrals',id)
    if(!ref||ref.status!=='pending'||ref.flagged||String(ref.referrer_id)===String(id))return
    const u=await tx.get('users',ref.referrer_id)
    if(!u||u.is_banned)return
    const s=state(u,await own(u.tg_id))
    const amount=Math.max(0,Math.min(2,20-s.monthlyEarned))
    await credit(tx,u,'friend:'+id,'earn_friend',amount,{buyer_id:id})
    await tx.put('referrals',id,{...ref,status:'confirmed',confirmed_at:now(),reward_bonuses:amount})
  })
}
export async function info(id){
  const u=await get('users',id),rows=await own(id),s=state(u,rows)
  const refs=(await list('referrals')).filter(x=>String(x.referrer_id)===String(id))
  const confirmed=refs.filter(x=>x.status==='confirmed').length
  const events=rows.filter(x=>!x.seen&&+x.amount>0&&!rows.some(y=>y.type==="refund"&&String(y.meta?.refund_of ?? y.ref_id)===String(x.id))).slice(-20).map(x=>({id:x.id,type:x.type,amount:x.amount,text:'Начислено бонусов за друга +'+x.amount}))
  return {success:true,confirmed,referralCount:confirmed,pendingReferrals:refs.filter(x=>x.status==='pending').length,onReviewReferrals:refs.filter(x=>x.flagged&&x.status==='pending').length,
    bonus_balance:s.balance-s.expired,bonus_available:s.available,bonus_held:s.held,bonus_held_days:s.nextUnlock?Math.ceil((Date.parse(s.nextUnlock)-Date.now())/day):0,
    held_text:s.held?'Ожидают подтверждения '+s.held:'',bonus_ttl_days:90,bonuses_expiring_soon:s.soon,converts_left_today:Math.max(0,5-s.converts),
    daily_reward:1,friend_reward:2,monthly_limit:20,bonuses_per_try:10,link:'https://t.me/'+((await get('settings','bot_name'))?.value||'GFstyleroom_bot')+'?startapp=ref_'+id,unseen_events:events,unseen:events.length,balance:u.balance}
}
export async function rewards({path,user,body}){
  const id=user.id
  if(path==='/api/referral/info')return info(id)
  if(path==='/api/referral/list'){
    const items=[]
    for(const r of (await list('referrals')).filter(r=>String(r.referrer_id)===String(id)).slice(-200).reverse()){
      const friend=await get('users',r.invited_id)
      items.push({invited_id:String(r.invited_id),first_name:friend?.first_name,photo_url:friend?.photo_url,status:r.status,created_at:r.created_at,confirmed_at:r.confirmed_at,reward_bonuses:r.reward_bonuses||0,on_review:!!r.flagged})
    }
    return {success:true,items}
  }
  if(['/api/referral/history','/api/referral/withdraw_history'].includes(path))return {success:true,items:(await own(id)).reverse().slice(0,100).map(({id,type,amount,created_at,available_at})=>({id,type,amount,created_at,held:Date.parse(available_at)>Date.now()}))}
  if(path==='/api/referral/seen'){
    for(const row of (await own(id)).filter(x=>!x.seen&&+x.amount>0).slice(-20))await atomic(async tx=>{
      const x=await tx.get(ledger,row.idempotency_key)
      if(x)await tx.put(ledger,row.idempotency_key,{...x,seen:true})
    })
    return {success:true}
  }
  if(!['/api/referral/convert','/api/loyalty/status','/api/loyalty/claim'].includes(path))return
  const out=await atomic(async tx=>{
    const u=await tx.get('users',id), rows=await own(id),s=state(u,rows)
    if(u.is_banned)return {error:'Доступ ограничен'}
    if(s.expired)await credit(tx,u,'expire:'+id+':'+rows.length,'expire',-s.expired)
    if(path==='/api/referral/convert'){
      if(!/^[a-zA-Z0-9_-]{1,120}$/.test(body.requestId||''))return {error:'Нужен номер запроса'}
      const key='convert:'+id+':'+body.requestId
      const duplicate=!!await tx.get(ledger,key)
      if(!duplicate){
        if(s.available<10||s.converts>=5)return {success:false,error:'Недостаточно бонусов или достигнут лимит'}
        u.balance=Number(u.balance)+1
        await credit(tx,u,key,'convert',-10)
      }
      return {success:true,balance:u.balance,duplicate,tries_added:duplicate?0:1}
    }
    const added=path.endsWith('/claim')&&s.canClaim?1:0
    if(added)await credit(tx,u,s.key,'daily',1)
    return {...s,added,balance:u.bonus_balance||0,available:s.available+added,monthlyEarned:s.monthlyEarned+added,claimedToday:s.claimedToday||!!added,canClaim:s.canClaim&&!added}
  })
  if(path.endsWith('/convert')&&out.success)out.info=await info(id)
  return out
}
