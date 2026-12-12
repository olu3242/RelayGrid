import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
class Element {
  children=[]
  append(node){this.children.push(node)}
  replaceChildren(){this.children=[]}
  find(text){return this.textContent===text?this:this.children.map(n=>n.find(text)).find(Boolean)}
}
const scenarios=[
 ['dispatcher','draft','Create order','create'],
 ['dispatcher','confirmed','Assign courier','assign'],
 ['dispatcher','on_hold','Resume delivery','resume'],
 ['dispatcher','on_hold','Authorize return','authorize_return'],
 ['courier','assigned','Pickup','pickup'],
 ['courier','picked_up','Report incident','incident'],
 ['courier','return_authorized','Record return','return'],
 ['courier','picked_up','Confirm delivery','deliver'],
 ['finance','delivered','Record simulated settlement','settle'],
 ['finance','on_hold'],['courier','on_hold'],['viewer','delivered'],
 ['dispatcher','confirmed',null,null,true]
]
for(const [role,state,button,command,empty] of scenarios){
 test([role,state,button||'restricted'].join(' '),async()=>{
  const nodes={workspace:new Element(),heading:{},login:{},exit:{},message:{}}
  nodes.workspace.dataset={}
  const calls=[]
  const fetch=async(url,opt)=>{
   let data=[]
   if(url.includes('token?'))data={access_token:'mock',user:{id:'driver'}}
   if(url.includes('memberships'))data=[{organization_id:'org',role}]
   if(url.includes('territories'))data=[{name:'SAT',id:'t'}]
   if(url.includes('pilot_order_page'))data={has_more:false,orders:[
     {job:'ticket',seq:4,actions:['create','quote','confirm','assign'],driver:'driver',pickup:'SAT-1',dropoff:'SAT-2',state}
   ]}
   if(url.includes('pilot_available_couriers')){
     assert.equal(role,'dispatcher')
     assert.equal(JSON.parse(opt.body).tenant,'org')
     data=empty?[]:[{driver:'available'}]
   }
   if(url.includes('/rpc/pilot_step'))calls.push(JSON.parse(opt.body))
   return {ok:true,json:async()=>data}
  }
  vm.runInNewContext(readFileSync('pilot/app.js','utf8'),{fetch,crypto,document:{getElementById:id=>nodes[id],createElement:()=>new Element()}})
  nodes.login.onsubmit({preventDefault(){},target:{0:{},1:{},reset(){}}})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(nodes.message.textContent,'')
  if(!button){
    assert.ok(nodes.workspace.find('SAT-1 → SAT-2'))
    assert.ok(!nodes.workspace.find('Record simulated settlement'))
    for(const label of ['Confirm delivery','Resume delivery','Authorize return','Record return','Assign courier'])
      assert.ok(!nodes.workspace.find(label))
    assert.equal(calls.length,0)
    return
  }
  if(command==='assign'){
    await nodes.workspace.find(button).onclick()
    assert.equal(calls.length,0)
    nodes.workspace.find('Available courier').children[0].value='available'
  }
  if(role==='courier')nodes.workspace.find('Synthetic evidence ID · 6–64 letters, digits, _ or -').children[0].value='scan01'
  await nodes.workspace.find(button).onclick()
  assert.equal(nodes.message.textContent,'')
  assert.equal(calls.length,1)
  assert.equal(calls[0].command,command)
  assert.equal(calls[0].tenant,'org')
  if(command==='assign')assert.equal(calls[0].details.driver,'available')
  if(role==='courier')assert.equal(calls[0].details.proof,'scan01')
 })
}

async function pageFixture(){
  const nodes={workspace:new Element(),heading:{},login:{},exit:{},message:{}}
  nodes.workspace.dataset={}
  const pages=[],writes=[]
  const stamp='2026-01-01T12:00:00.123456+00:00'
  const fetch=async(url,opt)=>{
    let data
    if(url.includes('token?'))data={access_token:'mock',user:{id:'user'}}
    else if(url.includes('memberships'))data=['a','b'].map(organization_id=>({organization_id,role:'finance'}))
    else if(url.includes('pilot_overview'))data={}
    else if(url.includes('pilot_order_page')){
      const args=JSON.parse(opt.body)
      pages.push(args)
      const index=args.before_job===null?1:Number(args.before_job)+1
      const state=args.wanted_state||'delivered'
      data={has_more:index<3,orders:[{
        job:String(index),created_at:stamp,state,seq:16,actions:Array(12).fill('deliver'),
        pickup:'SAT-'+index,dropoff:'SAT-9',cents:1001,
        journal:state==='settled'?{courier:700,operator_share:180,platform:121}:null
      }]}
    }else if(url.includes('pilot_step')){
      writes.push(JSON.parse(opt.body))
      data='settled'
    }else throw Error('Unexpected endpoint')
    return {ok:true,json:async()=>data}
  }
  vm.runInNewContext(readFileSync('pilot/app.js','utf8'),{fetch,crypto,document:{getElementById:id=>nodes[id],createElement:()=>new Element()}})
  nodes.login.onsubmit({preventDefault(){},target:{0:{},1:{},reset(){}}})
  await new Promise(resolve=>setImmediate(resolve))
  const find=text=>nodes.workspace.find(text)
  async function click(text){
    await find(text).onclick()
    assert.equal(nodes.message.textContent,'')
  }
  async function select(text,value){
    const field=find(text).children[0]
    field.value=value
    await field.onchange()
    assert.equal(nodes.message.textContent,'')
  }
  assert.equal(nodes.message.textContent,'')
  return {pages,writes,click,select,find,stamp}
}

test('cursor round trip preserves timestamp precision and navigates both ways',async()=>{
  const {pages,click,find,stamp}=await pageFixture()
  await click('Older')
  assert.deepEqual(pages.at(-1),{tenant:'a',before_time:stamp,before_job:'1',wanted_state:null,page_size:20})
  assert.ok(!find('SAT-1 → SAT-9'))
  await click('Older')
  assert.ok(!find('Older'))
  assert.ok(find('SAT-3 → SAT-9'))
  await click('Newer')
  assert.ok(find('SAT-2 → SAT-9'))
  await click('Newest')
  assert.equal(pages.at(-1).before_job,null)
})
test('switching filter or tenant resets paging and removes stale journal data',async()=>{
  const {pages,click,select,find}=await pageFixture()
  await click('Older')
  await select('Order status','settled')
  assert.equal(pages.at(-1).before_job,null)
  assert.ok(find('USD cents · Courier 700 / Operator 180 / Platform 121'))
  await click('Older')
  assert.equal(pages.at(-1).wanted_state,'settled')
  await select('Organization','b')
  assert.deepEqual(pages.at(-1),{tenant:'b',before_time:null,before_job:null,wanted_state:null,page_size:20})
  assert.ok(!find('USD cents · Courier 700 / Operator 180 / Platform 121'))
})
test('settling an older order uses its full revision and refreshes the same page',async()=>{
  const {pages,writes,click}=await pageFixture()
  await click('Older')
  await click('Record simulated settlement')
  assert.deepEqual(writes,[{tenant:'a',ticket:'2',revision:16,command:'settle',details:{}}])
  assert.deepEqual(pages.at(-1),pages.at(-2))
})

const context=vm.createContext({document:{getElementById:()=>({})}})
vm.runInContext(readFileSync('pilot/app.js','utf8'),context)
const route=context.pilotRoute
test('all 72 distinct lanes match the grid distance and deadline',()=>{
  for(let i=0;i<9;i++)for(let j=0;j<9;j++){
    if(i===j)continue
    const a='SAT-'+(i+1),b='SAT-'+(j+1)
    const minutes=5*(Math.abs(i%3-j%3)+Math.abs(Math.floor(i/3)-Math.floor(j/3)))
    const plan=route(a,b,[],minutes)
    assert.equal(plan.minutes,minutes)
    assert.equal(plan.path[0],a)
    assert.equal(plan.path.at(-1),b)
    assert.equal(route(a,b,[],minutes-1),null)
  }
})
test('route avoids closed zones and rejects impossible or invalid requests',()=>{
  const detour=route('SAT-1','SAT-3',['SAT-2'])
  assert.equal(detour.minutes,20)
  assert.ok(!detour.path.includes('SAT-2'))
  for(const closed of [['SAT-1'],['SAT-3'],['SAT-2','SAT-4'],['outside']])
    assert.equal(route('SAT-1','SAT-3',closed),null)
  assert.equal(route('SAT-0','SAT-1'),null)
  assert.equal(route('SAT-1','SAT-1'),null)
  assert.equal(route('SAT-1','SAT-3',[],NaN),null)
})

test('dispatch plan respects capacity and role without mutating order',()=>{
  const order=Object.freeze({state:'draft',pickup:'SAT-1',dropoff:'SAT-9'})
  assert.match(context.advise(order,'dispatcher',1),/review quote → confirm order → select.*20 min/)
  assert.match(context.advise(order,'dispatcher',0),/No available/)
  assert.equal(context.advise(order,'viewer',1),null)
})
test('incident review preserves human decision',()=>{
  assert.match(context.advise({state:'on_hold'},'courier'),/Retain custody/)
  assert.match(context.advise({state:'on_hold'},'dispatcher'),/Review the incident/)
})
test('finance checks policy and split even when total balances',()=>{
  const order={state:'settled',cents:1001,journal:{policy:'simulation-v1',debit:1001,courier:700,operator_share:180,platform:121}}
  assert.match(context.advise(order,'finance'),/split match/)
  order.journal.courier--
  order.journal.platform++
  assert.match(context.advise(order,'finance'),/mismatched/)
  assert.equal(context.advise(order,'courier'),null)
})
