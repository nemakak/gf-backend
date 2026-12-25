// CLI 0.3.0 transport. Never expose setup as a deployed endpoint.
import {resolveToken} from './node_modules/@tgcloud/cli/src/core/credentials.js'
import {getFiles,runFunction} from './node_modules/@tgcloud/cli/src/api/endpoints.js'
export async function run(source,args={}){
  const token=await resolveToken()
  const name='tasks/setup'
  const response=await runFunction(token,name,{[name]:source},args,{})
  if(response.result?.__error)throw Error('Telegram rejected setup')
  return response.result
}
export async function check(){
  const token=await resolveToken()
  const name=await run("import {api} from 'sdk'; export default async function(){return (await api.getMe()).username}")
  if(!/^[a-z0-9_]+bot$/i.test(name)||name.toLowerCase()==='gfstyleroom_bot')throw Error('Нужен отдельный тестовый бот')
  const files=await getFiles(token)
  if(!files.canonical_modules||Object.keys(files.canonical_modules).length||Object.keys(files.static?.manifest||files.static||{}).length)throw Error('Нужен пустой проект')
  console.log('Тестовый бот @'+name)
}
