import {table,text,integer,index} from 'sdk/db'
export const records=table('records',{
  id:text('id').primaryKey(), bucket:text('bucket').notNull(),
  value:text('value').notNull(), revision:integer('revision').notNull()
}, t=>({bucketIdx:index('records_bucket_id').on(t.bucket,t.id)}))
