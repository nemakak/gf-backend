const keys={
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
 for(const {id,bucket,value} of rows){
   await db.run("INSERT INTO records(id,bucket,value,revision) VALUES(:i,:b,:v,1) ON CONFLICT(id) DO NOTHING",{':i':id,':b':bucket,':v':value})
   const saved=await db.get("SELECT bucket,value FROM records WHERE id=:i",{':i':id})
   if(saved?.value!==value||saved.bucket!==bucket)throw Error('Mismatch')
 }
 return rows.length
}`
