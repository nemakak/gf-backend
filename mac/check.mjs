export async function inspect(identity,project,log=()=>{}){
  let name
  try{name=await identity()}catch{return 'Не удалось вызвать Telegram getMe через CLI run. Проверь доступ Serverless.'}
  if(typeof name!=='string'||!/^[a-z0-9_]+bot$/i.test(name))return 'Telegram не вернул имя бота. Публикация заблокирована.'
  log('Подключён @'+name)
  if(name.toLowerCase()==='gfstyleroom_bot')return 'Это основной бот. Создай отдельного бота через /newbot и используй его CLI Access.'
  let files
  try{files=await project()}catch{return 'Не удалось проверить содержимое проекта Telegram.'}
  if(files?.revision!==0)return 'Проект не новый или Telegram не вернул номер версии. Нужен новый тестовый бот.'
  if(Object.keys(files.canonical_modules??{}).length)return 'В проекте уже есть серверные модули.'
  if(Object.keys(files.static?.manifest??files.static??{}).length)return 'В проекте уже есть файлы мини-приложения.'
  return null
}
