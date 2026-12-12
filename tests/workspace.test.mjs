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
for(const [role,button,command] of [['dispatcher','Create order','create'],['courier','pickup','pickup'],['finance','Record simulated settlement','settle'],['viewer',null,null]]){
 test(role,async()=>{
  const nodes={workspace:new Element(),heading:{},login:{},exit:{},message:{}}
  nodes.workspace.dataset={}
  const calls=[]
  const fetch=async(url,opt)=>{
   let data=[]
   if(url.includes('token?'))data={access_token:'mock',user:{id:'driver'}}
   if(url.includes('memberships'))data=[{organization_id:'org',role}]
   if(url.includes('territories'))data=[{name:'SAT',id:'t'}]
   if(url.includes('pilot_events'))data=[{job:'ticket',seq:4,action:'assign',payload:{driver:'driver',from:'SAT-1',to:'SAT-2'},state:role==='courier'?'assigned':'delivered'}]
   if(url.includes('/rpc/'))calls.push(JSON.parse(opt.body))
   return {ok:true,json:async()=>data}
  }
  vm.runInNewContext(readFileSync('pilot/app.js','utf8'),{fetch,crypto,document:{getElementById:id=>nodes[id],createElement:()=>new Element()}})
  nodes.login.onsubmit({preventDefault(){},target:{0:{},1:{},reset(){}}})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(nodes.message.textContent,'')
  if(!button){
    assert.ok(nodes.workspace.find('SAT-1 → SAT-2'))
    assert.ok(!nodes.workspace.find('Record simulated settlement'))
    return
  }
  if(role==='courier')nodes.workspace.find('Synthetic evidence ID · 6–64 letters, digits, _ or -').children[0].value='scan01'
  await nodes.workspace.find(button).onclick()
  assert.equal(nodes.message.textContent,'')
  assert.equal(calls.length,1)
  assert.equal(calls[0].command,command)
  assert.equal(calls[0].tenant,'org')
 })
}
