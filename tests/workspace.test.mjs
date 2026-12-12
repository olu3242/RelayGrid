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
   if(url.includes('pilot_events'))data=[{job:'ticket',seq:4,action:'assign',payload:{driver:'driver',from:'SAT-1',to:'SAT-2'},state}]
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
