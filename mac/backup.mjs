import {randomBytes,createCipheriv,createDecipheriv} from 'node:crypto'
import {gzipSync,gunzipSync} from 'node:zlib'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import assert from 'node:assert/strict'
import {run} from './cloud.mjs'

const source=`import {db,api} from 'sdk'
export default async function({cursor}){
  if((await api.getMe()).username!=='GFstyleroom_bot')throw Error('Wrong bot')
  const stats=await db.get('SELECT count(*) AS n,sum(revision) AS rev FROM records')
  const rows=await db.all('SELECT id,bucket,value,revision FROM records WHERE id>:id ORDER BY id LIMIT 80',{':id':cursor})
  return {stats,rows}
}`
async function snapshot(){
  let cursor='',stamp
  const result=[]
  for(;;){
    const {stats,rows}=await run(source,{cursor})
    stamp??=stats
    assert.deepEqual(stats,stamp,'Data changed during backup')
    if(!rows.length)break
    result.push(...rows)
    cursor=rows.at(-1).id
  }
  assert.ok(result.length && result.length===stamp.n)
  return result
}
function encrypt(rows,key){
  const iv=randomBytes(12)
  const cipher=createCipheriv('aes-256-gcm',key,iv)
  const body=cipher.update(gzipSync(JSON.stringify(rows)))
  const tail=cipher.final()
  return Buffer.concat([iv,cipher.getAuthTag(),body,tail])
}
function verify(data,key,rows){
  const cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12))
  cipher.setAuthTag(data.subarray(12,28))
  const plain=Buffer.concat([cipher.update(data.subarray(28)),cipher.final()])
  const sql=new DatabaseSync(':memory:')
  sql.exec('CREATE TABLE records(id TEXT PRIMARY KEY,bucket TEXT NOT NULL,value TEXT NOT NULL,revision INTEGER NOT NULL)')
  const insert=sql.prepare('INSERT INTO records VALUES (?,?,?,?)')
  for(const r of JSON.parse(gunzipSync(plain))){
    JSON.parse(r.value)
    insert.run(r.id,r.bucket,r.value,r.revision)
  }
  const restored=sql.prepare('SELECT * FROM records ORDER BY id').all()
  assert.equal(restored.length,rows.length)
  assert.ok(restored.every((row,i)=>Object.keys(row).every(k=>row[k]===rows[i][k])))
  sql.close()
}
async function main(){
  if(process.argv[2]==='--test'){
    const rows=[{id:'a',bucket:'test',value:'{}',revision:1}]
    const key=randomBytes(32),data=encrypt(rows,key)
    verify(data,key,rows)
    data[30]^=1
    assert.throws(()=>verify(data,key,rows))
    return console.log('Backup test OK')
  }
  assert.equal(process.argv[2],'--save')
  const rows=await snapshot()
  const root=homedir()+'/Library/Application Support/Style Room'
  const dir=homedir()+'/Style Room Backups'
  for(const path of [root,dir])mkdirSync(path,{recursive:true,mode:0o700})
  const options={flag:'wx',mode:0o600}
  const secret=root+'/backup.key'
  try{writeFileSync(secret,randomBytes(32),options)}catch(e){if(e.code!=='EEXIST')throw e}
  const key=readFileSync(secret)
  const file=dir+'/'+Date.now()+'.gfb'
  const data=encrypt(rows,key)
  verify(data,key,rows)
  writeFileSync(file,data,options)
  assert.ok(readFileSync(file).equals(data))
  console.log('Verified records:',rows.length,file.split('/').pop())
}
main().catch(e=>{console.error('Backup stopped',e.code||e.type||e.name);process.exitCode=1})
