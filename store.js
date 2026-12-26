'use strict';
// A única fonte de verdade: PostgreSQL. Sem fallback local ou dados simulados.
function createRepository(){
  let pool, schemaPromise;
  function getPool(){
    if(pool)return pool;
    const connectionString=process.env.DATABASE_URL||process.env.POSTGRES_URL||process.env.DATABASE_URL_UNPOOLED||process.env.POSTGRES_URL_NON_POOLING;
    if(!connectionString)throw Object.assign(new Error('Banco não configurado.'),{code:'DATABASE_URL_REQUIRED'});
    const {Pool}=require('pg');
    pool=new Pool({connectionString,max:2,connectionTimeoutMillis:10000,idleTimeoutMillis:10000,allowExitOnIdle:true});
    pool.on('error',e=>console.error('PostgreSQL: conexão inativa indisponível',e.code||e.name));
    return pool;
  }
  async function ensureSchema(){
    if(schemaPromise)return schemaPromise;
    schemaPromise=(async()=>{
      const client=await getPool().connect();
      try{
        await client.query('BEGIN');
        // Exclusive advisory lock avoids concurrently creating the same tables.
        await client.query('SELECT pg_advisory_xact_lock(114028, 1)');
        await client.query('CREATE TABLE IF NOT EXISTS pd_cloud_state (id integer PRIMARY KEY CHECK (id = 1), payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
        await client.query('CREATE TABLE IF NOT EXISTS pd_cloud_backups (id bigserial PRIMARY KEY, filename text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), snapshot jsonb NOT NULL)');
        await client.query("INSERT INTO pd_cloud_state (id, payload) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING");
        await client.query('COMMIT');
      }catch(err){try{await client.query('ROLLBACK');}catch{}throw err;}finally{client.release();}
    })().catch(err=>{schemaPromise=null;throw err;});
    return schemaPromise;
  }
  return {
    async transact(fn){
      await ensureSchema();
      const client=await getPool().connect();
      let committed=false;
      try{
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '10s'");
        await client.query("SET LOCAL statement_timeout = '20s'");
        const {rows}=await client.query('SELECT payload FROM pd_cloud_state WHERE id = 1 FOR UPDATE');
        const previous=JSON.stringify(rows[0].payload);
        const result=await fn(rows[0].payload);
        const json=JSON.stringify(result.payload);
        if(json!==previous)await client.query('UPDATE pd_cloud_state SET payload = $1::jsonb, updated_at = now() WHERE id = 1',[json]);
        for(const backup of result.backups||[]){
          await client.query('INSERT INTO pd_cloud_backups (filename, snapshot) VALUES ($1,$2::jsonb)',[backup.filename,JSON.stringify(backup.snapshot)]);
        }
        if(result.backups?.length)await client.query('DELETE FROM pd_cloud_backups WHERE id IN (SELECT id FROM pd_cloud_backups ORDER BY created_at DESC, id DESC OFFSET 90)');
        await client.query('COMMIT');committed=true;
        return result.response;
      }catch(e){if(!committed)try{await client.query('ROLLBACK');}catch{}throw e;}finally{client.release();}
    }
  };
}
module.exports={createRepository};
