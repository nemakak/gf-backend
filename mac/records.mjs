// These tables stay in Neon. No old events are replayed.
export const retained=['error_log','playing_with_neon','products_backup_20251007',
  'users_backup_20251007','users_backup_20251008','users_backup_20251008_2','wheel_spins']
export const settings=['maintenance','maintenance_text','one_time_message','tries_price','terms','support',
  'ref_bonus','streak_enabled','daily_bonus','start_balance','streak_reward_own']
const keys={
  referral_cashback:['id'],scheduled_broadcasts:['id'],streak_rewards:['day'],tryons:['id'],
  users:['tg_id'],subscriptions:['id'],gifts:['gift_code'],payments:['charge_id'],
  referrals:['invited_id'],bonus_transactions:['idempotency_key'],app_settings:['key'],
  achievements:['user_id','code'],favorites:['user_id','product_id'],one_time_shown:['tg_id'],
  promo_codes:['code'],promo_uses:['code','tg_id'],
  products:['id'],tryon_history:['id'],product_views:['id'],generations:['id'],
  banners:['id'],ideas:['id'],user_notes:['id'],referral_rewards:['id']
}
export const tables=Object.keys(keys)
export function convert(table,row){
  const key=keys[table].map(field=>{
    if(row[field]==null||row[field]==='')throw Error('Missing key')
    return String(row[field])
  }).join(':')
  const bucket=table==='app_settings'?'settings':table
  const value={...row}
  if(table==='gifts'&&!row.claimed&&!row.charge_id)value.requires_review=true
  if(table==='users'){
    value.balance=Number(row.balance??0)+Number(row.own_tries??0)
    if(!Number.isSafeInteger(value.balance))throw Error('Invalid balance')
    value.own_tries=0
  }
  return {id:bucket+':'+key,bucket,value:JSON.stringify(value)}
}
// Never overwrite a record. Retrying the same snapshot is safe.
export const remote=`import {db,api} from 'sdk'
export default async function({rows}){
 if((await api.getMe()).username.toLowerCase()!=='gfstyleroom_bot')throw Error('Unexpected bot')
 if(!rows.length||rows.length>40)throw Error('Invalid batch')
 const params={},ids=[],tuples=[]
 rows.forEach(({id,bucket,value},i)=>{
   params[':i'+i]=id
   params[':b'+i]=bucket
   params[':v'+i]=value
   ids.push(':i'+i)
   tuples.push('(:i'+i+',:b'+i+',:v'+i+',1)')
 })
 await db.run('INSERT INTO records(id,bucket,value,revision) VALUES '+tuples.join(',')+' ON CONFLICT(id) DO NOTHING',params)
 const binds={}
 ids.forEach((key,i)=>{binds[key]=rows[i].id})
 const saved=await db.all('SELECT id,bucket,value FROM records WHERE id IN ('+ids.join(',')+')',binds)
 const byId=new Map(saved.map(x=>[x.id,x]))
 if(byId.size!==rows.length||rows.some(x=>byId.get(x.id)?.value!==x.value||byId.get(x.id)?.bucket!==x.bucket))throw Error('Mismatch')
 return rows.length
}`
