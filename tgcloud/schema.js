import {table,text,integer} from 'sdk/db'
export const records=table('records',{
  id:text('id').primaryKey(), bucket:text('bucket').notNull(),
  value:text('value').notNull(), revision:integer('revision').notNull()
})
