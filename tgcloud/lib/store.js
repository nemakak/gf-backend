import {db} from 'sdk'

const keyOf=(table,key)=>{
  if(key==null || key==='') throw Error('Missing record key')
  return table+':'+key
}
const read=id=>db.get('SELECT value,revision FROM records WHERE id=:id',{':id':id})
export async function get(table,key){
  return JSON.parse((await read(keyOf(table,key)))?.value ?? 'null')
}
export async function list(table,activeOnly=false){
  const filter=activeOnly&&table==='products'?" AND json_extract(value,'$.is_active')=1":""
  const result=[]
  let cursor=''
  for(;;){
    const page=await db.all('SELECT id,value FROM records WHERE bucket=:b AND id>:i'+filter+' ORDER BY id LIMIT 100',{':b':table,':i':cursor})
    if(!page.length)return result
    for(const row of page){
      cursor=row.id
      if(row.value!=='null') result.push(JSON.parse(row.value))
    }
  }
}
// All touched keys participate in a single SQLite statement. A stale
// revision violates NOT NULL and rolls back every row, including inserts.
// Callers serialize list-based decisions by touching the owner record.
export async function atomic(fn){
  for(let attempt=0;attempt<5;attempt++){
    const rows=new Map()
    async function entry(bucket,key){
      const id=keyOf(bucket,key)
      if(!rows.has(id)){
        const old=await read(id)
        if(!rows.has(id)) rows.set(id,{id,bucket,value:old?.value??'null',revision:Number(old?.revision||0)+1})
      }
      return rows.get(id)
    }
    let dirty=false
    const tx={list,async get(t,k){return JSON.parse((await entry(t,k)).value)},
      async put(t,k,v){(await entry(t,k)).value=JSON.stringify(v);dirty=true},
      async del(t,k){await tx.put(t,k,null)}}
    const result=await fn(tx)
    if(!dirty)return result
    const params={}
    const values=[...rows.values()].map((row,i)=>'('+Object.entries(row).map(([field,value])=>{
      const name=':'+field+i
      params[name]=value
      return name
    }).join(',')+')')
    try{
      await db.run('INSERT INTO records(id,bucket,value,revision) VALUES '+values.join(',')+
        ' ON CONFLICT(id) DO UPDATE SET value=excluded.value, revision=CASE WHEN records.revision+1=excluded.revision THEN excluded.revision ELSE NULL END',params)
      return result
    }catch(error){
      if(attempt===4||!/constraint|not null|busy|locked/i.test(String(error))) throw error
    }
  }
}
export const put=(t,k,v)=>atomic(tx=>tx.put(t,k,v))
export const del=(t,k)=>atomic(tx=>tx.del(t,k))
