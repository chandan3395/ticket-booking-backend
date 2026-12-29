// Disposable clean databases only. Existing databases are never reset or downgraded.
import fs from 'node:fs';
import path from 'node:path';
import paths from '../src/config/paths.js';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import pg from 'pg';
import {runner} from 'node-pg-migrate';
if (process.env.NODE_ENV === 'production') throw new Error('Migration audit is for local disposable databases only');
const credentials = dotenv.parse(fs.readFileSync(path.join(paths.projectRoot,'.env')));
const connection = {host:credentials.PGHOST,port:Number(credentials.PGPORT||5432),user:credentials.PGUSER,password:credentials.PGPASSWORD,connectionTimeoutMillis:3000};
const admin = new pg.Client({...connection,database:'postgres'});
const files = fs.readdirSync(path.join(paths.backendRoot,'migrations')).filter(f=>f.endsWith('.js')).sort();
const results=[];
const blocked = ['1792500000000','1792600000000','1792700000000','1792900000000'];
const quote = value => '"'+value.replaceAll('"','""')+'"';
await admin.connect();
try {
  for (const profile of ['development','test','simulation']) {
    const database=`ticket_audit_${profile}_${crypto.randomBytes(6).toString('hex')}`;
    await admin.query(`CREATE DATABASE ${quote(database)}`);
    const client=new pg.Client({...connection,database});
    await client.connect();
    const migrate=async(direction)=>runner({dbClient:client,dir:path.join(paths.backendRoot,'migrations'),direction,count:1,checkOrder:true,migrationsTable:'pgmigrations',log:()=>{},logger:{info:()=>{},warn:()=>{},error:()=>{}}});
    const steps=[];
    try {
      for(const file of files) {
        await migrate('up');
        if(blocked.some(prefix=>file.startsWith(prefix))) {
          let refused=false;
          try {await migrate('down');} catch (error) {
            if (!/Engine traces are evidence|Archive verification evidence|Durable stream cursors|Archive exported evidence/.test(error.message)) throw error;
            refused=true;await client.query('ROLLBACK');
          }
          if(!refused)throw new Error('Evidence-preserving downgrade unexpectedly succeeded');
          steps.push({migration:file,up:'PASS',down:'EXPECTED_REFUSAL'});
        } else {
          await migrate('down');await migrate('up');
          steps.push({migration:file,up:'PASS',down:'PASS_ON_EMPTY_DATABASE'});
        }
      }
      const constraints=(await client.query("SELECT conrelid::regclass::text AS table_name,conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1,2")).rows;
      const indexes=(await client.query("SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1,2")).rows;
      const applied=(await client.query('SELECT count(*)::int AS n FROM pgmigrations')).rows[0].n;
      if(applied!==files.length)throw new Error('Migration count mismatch');
      results.push({profile,clean_database:true,applied,steps,constraints:constraints.length,indexes:indexes.length,
        schema_hash:crypto.createHash('sha256').update(JSON.stringify({constraints,indexes})).digest('hex')});
    } finally {
      await client.end();
      // Only this exact random database, successfully created above in this invocation.
      await admin.query(`DROP DATABASE ${quote(database)}`);
    }
  }
  if(new Set(results.map(r=>r.schema_hash)).size!==1)throw new Error('Clean schema profiles differ');
  console.log(JSON.stringify({note:'Fresh scratch database names on the existing instance; runtime profile identity guards are tested separately against named databases.',results},null,2));
} finally {await admin.end();}
