import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const sql=readFileSync('database/001_foundation.sql','utf8')
const pilot=readFileSync('database/002_pilot.sql','utf8')
const app=readFileSync('pilot/app.js','utf8')

test('all foundation tables enable RLS',()=>{
 for(const name of ['organizations','organization_memberships','territories','delivery_orders'])
   assert.match(sql,new RegExp('alter table public\\.'+name+' enable row level security','i'))
})
test('pilot event and journal tables enable RLS',()=>{
 for(const name of ['pilot_events','pilot_journal'])
   assert.match(pilot,new RegExp('alter table public\\.'+name+' enable row level security','i'))
})
test('anonymous roles cannot execute pilot transitions',()=>{
 assert.match(pilot,/revoke all on function public\.pilot_step\([^;]+ from public,anon/i)
 assert.match(pilot,/grant execute on function public\.pilot_step\([^;]+ to authenticated/i)
})
test('privileged transition validates caller membership',()=>{
 assert.match(pilot,/uid uuid := auth\.uid\(\)/)
 assert.match(pilot,/where organization_id=tenant and user_id=uid for share/)
 assert.match(pilot,/member_role is null or member_role='viewer'/)
})
test('no privileged secret embedded in browser',()=>{
 assert.doesNotMatch(app,/service_role|sb_secret_|SUPABASE_SERVICE_ROLE_KEY/i)
 assert.match(app,/sb_publishable_/)
})
