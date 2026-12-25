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
import {inspect} from './check.mjs'
export async function check(){
  const token=await resolveToken()
  const problem=await inspect(
    ()=>run("import {api} from 'sdk'; export default async function(){return (await api.getMe()).username}"),
    ()=>getFiles(token),console.log)
  if(problem){console.error(problem);process.exitCode=1}
  else console.log('Проверка пройдена. Новый тестовый проект.')
}
