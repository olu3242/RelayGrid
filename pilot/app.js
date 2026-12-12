const base='https://npyzastyanbwxptoutek.supabase.co'
const key='sb_publishable_hd1q0q0db-9pbcn3Yb_7oA_W4mUkqik'
const el=id=>document.getElementById(id)
const root=el('workspace')
let session,org,busy=false
async function api(path,data){
  const response=await fetch(base+path,{
    method:data?'POST':'GET',
    headers:{apikey:key,'Content-Type':'application/json',
      ...(session?{Authorization:'Bearer '+session.access_token}:{})},
    body:JSON.stringify(data)
  })
  if(!response.ok) throw Error(session?'Request declined. Refresh to check current access and job state.':'Sign-in failed. Check your pilot credentials.')
  return response.json()
}
async function perform(action){
  if(busy)return
  busy=true
  root.inert=true
  el('message').textContent=''
  try{await action()}catch(error){el('message').textContent=error.message}
  finally{busy=false;root.inert=false}
}
function add(parent,type,text){
  const node=document.createElement(type)
  node.textContent=text
  parent.append(node)
  return node
}
function button(parent,label,action){
  add(parent,'button',label).onclick=()=>perform(action)
}
function field(parent,label,options){
  const node=add(add(parent,'label',label),options?'select':'input','')
  if(options)for(const [value,name] of options)add(node,'option',name).value=value
  return node
}
el('exit').onclick=()=>perform(async()=>{
  const response=await fetch(base+'/auth/v1/logout?scope=local',{method:'POST',headers:{apikey:key,Authorization:'Bearer '+session.access_token}})
  if(!response.ok&&response.status!==401)throw Error('Sign-out failed. Retry or close this tab.')
  location.reload()
})
el('login').onsubmit=event=>{
  event.preventDefault()
  const form=event.target
  perform(async()=>{
    session=await api('/auth/v1/token?grant_type=password',{email:form[0].value,password:form[1].value})
    form.reset()
    form.hidden=true
    el('exit').hidden=false
    await refresh()
  })
}
const states=['draft','quoted','confirmed','assigned','picked_up','on_hold','return_authorized','failed','delivered','settled','cancelled']
let cursors=[null],filter=''
function firstPage(state=''){
  filter=state
  cursors=[null]
  return refresh()
}
async function refresh(){
  root.replaceChildren()
  button(root,'Refresh',refresh)
  const memberships=await api('/rest/v1/organization_memberships?select=organization_id,role,organizations(name)')
  const active=memberships.find(m=>m.organization_id===org)||memberships[0]
  if(!active)return add(root,'p','No pilot membership assigned.')
  if(org!==active.organization_id){
    cursors=[null]
    filter=''
  }
  org=active.organization_id
  const picker=field(root,'Organization',memberships.map(m=>[m.organization_id,m.organizations?.name||m.organization_id]))
  picker.value=org
  picker.onchange=()=>perform(async()=>{org=picker.value;await firstPage()})
  const role=active.role
  const dispatch=['admin','owner','dispatcher'].includes(role)
  const requester=['customer','merchant'].includes(role)
  const hq=['admin','owner'].includes(role)
  root.dataset.persona=({customer:'personal',merchant:'business',dispatcher:'fleet',owner:'hq',admin:'hq'})[role]||role
  el('heading').textContent=hq?'Headquarters':requester?(role==='merchant'?'Merchant orders':'My deliveries'):dispatch?'Fleet dispatch':role==='finance'?'Settlement review':role==='courier'?'Courier tasks':'Pilot activity'
  if(dispatch||role==='finance'){
    const summary=await api('/rest/v1/rpc/pilot_overview',{tenant:org})
    if(summary.total!==undefined){
      const stats=add(root,'section','')
      stats.className='stats'
      for(const [name,key] of [['Orders','total'],['Awaiting quote or assignment','waiting'],['On hold','held'],['Delivered, unsettled','delivered'],['Settled','settled']]){
        const cell=add(stats,'div','')
        add(cell,'strong',String(summary[key]))
        add(cell,'div',name)
      }
      if(hq||role==='finance')add(stats,'div','Simulated volume $'+(summary.volume/100).toFixed(2))
      button(stats,'Review holds',()=>firstPage('on_hold'))
    }
  }
  const controls=add(root,'nav','')
  const statePicker=field(controls,'Order status',[['','All orders'],...states.map(s=>[s,s.replaceAll('_',' ')])])
  statePicker.value=filter
  statePicker.onchange=()=>perform(()=>firstPage(statePicker.value))
  const cursor=cursors.at(-1)
  const {orders,has_more}=await api(requester?'/rest/v1/rpc/pilot_my_orders':'/rest/v1/rpc/pilot_order_page',{
    tenant:org,before_time:cursor?.created_at??null,before_job:cursor?.job??null,
    wanted_state:filter||null,page_size:20
  })
  function navigation(parent){
    add(parent,'small','Page '+cursors.length+' · '+orders.length+' '+(orders.length===1?'order':'orders'))
    if(cursor){
      button(parent,'Newest',()=>firstPage(filter))
      if(cursors.length>2)button(parent,'Newer',()=>{cursors.pop();return refresh()})
    }
    if(has_more){
      const {created_at,job}=orders.at(-1)
      button(parent,'Older',()=>{cursors.push({created_at,job});return refresh()})
    }
  }
  navigation(controls)
  function step(job,revision,command,details={}){
    return async()=>{
      await api('/rest/v1/rpc/pilot_step',{tenant:org,ticket:job,revision,command,details})
      if(command==='create')await firstPage()
      else await refresh()
    }
  }
  let roster=[],territoriesForRepeat
  if(dispatch){
    if(orders.some(order=>['draft','quoted','confirmed','failed'].includes(order.state))){
      roster=await api('/rest/v1/rpc/pilot_available_couriers',{tenant:org})
    }
  }
  if(dispatch||requester){
    const territories=await api('/rest/v1/territories?operator_organization_id=eq.'+org+'&status=eq.pilot&city=eq.San%20Antonio')
    if(territories.length===1)territoriesForRepeat=territories[0].id
    const panel=add(root,'section','')
    add(panel,'h2','New simulated order')
    if(!territories.length)add(panel,'p','No pilot territory available.')
    else{
      const territory=field(panel,'Territory',territories.map(t=>[t.id,t.name]))
      const lanes=Array.from({length:9},(_,i)=>['SAT-'+(i+1),'SAT-'+(i+1)])
      const from=field(panel,'Pickup zone',lanes),to=field(panel,'Delivery zone',lanes)
      to.selectedIndex=1
      if(role==='merchant'){
        const batch=add(panel,'details','')
        add(batch,'summary','Create multiple orders')
        add(batch,'p','Use the territory above. Enter 2–20 pickup and delivery pairs, one per line. Each order receives its own quote.')
        const lines=add(add(batch,'label','Zone pairs'),'textarea','')
        lines.placeholder='SAT-1,SAT-2\nSAT-2,SAT-3'
        lines.rows=5
        lines.style.cssText='display:block;width:100%;padding:12px'
        const ids=Array.from({length:20},()=>crypto.randomUUID())
        button(batch,'Submit batch',async()=>{
          const rows=lines.value.trim().split(/\r?\n/)
          if(rows.length<2||rows.length>20)throw Error('Enter 2–20 lines.')
          const items=rows.map((line,i)=>{
            const pair=line.toUpperCase().split(',').map(zone=>zone.trim())
            if(pair.length!==2||pair[0]===pair[1]||pair.some(z=>!/^SAT-[1-9]$/.test(z)))
              throw Error('Check line '+(i+1)+'. Use two distinct zones, for example SAT-1,SAT-2.')
            return {ticket:ids[i],territory:territory.value,from:pair[0],to:pair[1]}
          })
          await api('/rest/v1/rpc/pilot_batch',{tenant:org,items})
          await firstPage()
          el('message').textContent=items.length+' orders submitted for quotes.'
        })
      }
      const ticket=crypto.randomUUID()
      button(panel,'Create order',()=>step(ticket,0,'create',{territory:territory.value,from:from.value,to:to.value})())
    }
  }
  let count=0
  for(const order of orders){
    const {job,state,seq,driver,pickup,dropoff,actions:history,cents:fee}=order
    if(role==='courier'&&driver!==session.user.id)continue
    count++
    const card=add(root,'article','')
    add(card,'small',job.slice(0,8)+' / '+state.replaceAll('_',' '))
    add(card,'h2',pickup+' → '+dropoff)
    if(dispatch&&['draft','quoted','confirmed'].includes(state))routePanel(card,pickup,dropoff)
    const advice=advise(order,role,roster.length)
    if(advice)add(card,'aside','Advisory only · '+advice)
    const prefix=seq>history.length?'Latest '+history.length+' of '+seq+' events · ':''
    add(card,'p',prefix+history.map(a=>a.replaceAll('_',' ')).join(' → '))
    if(fee)add(card,'p','Simulated fee · $'+(fee/100).toFixed(2))
    if(requester){
      if(state==='draft')add(card,'p','Waiting for a fleet quote. Refresh to check for updates.')
      if(state==='quoted')button(card,'Accept quote',step(job,seq,'confirm'))
      if(['draft','quoted','confirmed'].includes(state))button(card,'Cancel order',step(job,seq,'cancel'))
      if(role==='merchant'){
        const lane=territoriesForRepeat
        if(lane)button(card,'Repeat order',step(crypto.randomUUID(),0,'create',{territory:lane,from:pickup,to:dropoff}))
      }
    }
    if(state==='on_hold'){
      add(card,'p','Delivery paused. The courier retains custody until dispatch reviews the incident.')
      if(dispatch){
        add(card,'p','Incident evidence · '+order.incident)
        button(card,'Resume delivery',step(job,seq,'resume'))
        button(card,'Authorize return',step(job,seq,'authorize_return'))
      }
    }
    if(state==='return_authorized'){
      add(card,'p','Return to the pickup zone. Capacity stays reserved until the courier records return evidence.')
    }
    if(dispatch){
      const next={draft:'quote',quoted:'confirm',confirmed:'assign',failed:'retry'}[state]
      if(next==='confirm'&&order.requester_order)add(card,'p','Waiting for requester approval.')
      else if(next){
        if(next==='assign'){
          if(roster.length){
            const picker=field(card,'Available courier',[['','Choose a courier'],...roster.map(r=>[r.driver,r.driver])])
            button(card,'Assign courier',()=>{
              if(!roster.some(r=>r.driver===picker.value))throw Error('Choose an available courier first.')
              return step(job,seq,'assign',{driver:picker.value})()
            })
          }else add(card,'p','No courier available. Refresh after a delivery or return.')
        }else if(next==='quote'){
          const cents=field(card,'Quote in cents')
          button(card,'Quote',()=>step(job,seq,'quote',{cents:cents.value.trim()})())
        }else button(card,next==='retry'?'Retry order':'Confirm order',step(job,seq,next))
        if(state!=='failed')button(card,'Cancel order',step(job,seq,'cancel'))
      }
    }
    const actions={
      assigned:[['pickup','Pickup'],['fail','Report failed pickup']],
      picked_up:[['deliver','Confirm delivery'],['incident','Report incident']],
      return_authorized:[['return','Record return']]
    }[state]
    if(role==='courier'&&actions){
      add(card,'p',state==='assigned'?'Collect at '+pickup:state==='picked_up'?'Deliver to '+dropoff:'Return to '+pickup)
      const proof=field(card,'Synthetic evidence ID · 6–64 letters, digits, _ or -')
      for(const [action,label] of actions)
        button(card,label,()=>step(job,seq,action,{proof:proof.value.trim()})())
    }
    if(role==='finance'&&state==='delivered')button(card,'Record simulated settlement',step(job,seq,'settle'))
    const row=role==='finance'&&order.journal
    if(row)add(card,'p','USD cents · Courier '+row.courier+' / Operator '+row.operator_share+' / Platform '+row.platform)
  }
  if(!count)add(root,'p',cursor||filter?'No matching orders on this page.':'No jobs in this workspace.')
  if(count>4&&(cursor||has_more))navigation(add(root,'nav',''))
}

// Synthetic three-by-three pilot grid. Each road takes five simulated minutes.
// Breadth-first search gives a shortest feasible path for equal edge costs.
function pilotRoute(start,end,closed=[],budget=30){
  const zones=Array.from({length:9},(_,i)=>'SAT-'+(i+1))
  if(!zones.includes(start)||!zones.includes(end)||start===end||
     !Array.isArray(closed)||closed.some(z=>!zones.includes(z))||
     !Number.isSafeInteger(budget)||budget<0)return null
  const visited=new Set(closed)
  if(visited.has(start))return null
  visited.add(start)
  const queue=[[start]]
  for(const path of queue){
    const here=zones.indexOf(path.at(-1))
    const minutes=5*(path.length-1)
    if(path.at(-1)===end)return {path,minutes}
    if(minutes+5>budget)continue
    for(const [i,zone] of zones.entries()){
      const distance=Math.abs(i%3-here%3)+Math.abs(Math.floor(i/3)-Math.floor(here/3))
      if(distance!==1||visited.has(zone))continue
      visited.add(zone)
      queue.push([...path,zone])
    }
  }
  return null
}

function routePanel(card,pickup,dropoff){
  const panel=add(card,'details','')
  add(panel,'summary','Simulate a route')
  add(panel,'p','Synthetic grid · 5 minutes per link. This estimate does not change the order.')
  const closed=field(panel,'Closed zone',[['','None'],...Array.from({length:9},(_,i)=>{
    const name='SAT-'+(i+1)
    return [name,name]
  })])
  const limit=field(panel,'Maximum travel time', [10,15,20,30,40].map(n=>[String(n),n+' min']))
  limit.value='30'
  const result=add(panel,'output','')
  function update(){
    const plan=pilotRoute(pickup,dropoff,closed.value?[closed.value]:[],Number(limit.value))
    result.textContent=plan?plan.minutes+' min · '+plan.path.join(' → '):'No feasible path within these constraints.'
  }
  closed.onchange=limit.onchange=update
  update()
}

// Symbolic planner. Search simulated transitions only. No API or command capability.
function advise(order,role,available){
  const {state,pickup,dropoff,cents,journal}=order
  const dispatch=['owner','admin','dispatcher'].includes(role)
  if(role==='finance'){
    if(state==='settled'){
      const fee=Number(cents)
      const balanced=Number.isSafeInteger(fee)&&fee>=100&&journal?.policy==='simulation-v1'&&
        journal.debit===fee&&journal.courier===Math.floor(fee*70/100)&&
        journal.operator_share===Math.floor(fee*18/100)&&
        journal.platform===fee-journal.courier-journal.operator_share
      return balanced?'Reconciliation · Quote and simulated split match.':'Reconciliation · Review missing or mismatched journal data.'
    }
    return state==='delivered'?'Finance · Review delivery evidence and the quote before settlement.':null
  }
  if(!dispatch&&role!=='courier')return null
  if(state==='on_hold')return dispatch?'Recovery · Review the incident before choosing resume or return.':'Recovery · Retain custody pending dispatch review.'
  if(state==='return_authorized')return 'Recovery · A return scan is required before capacity is released.'
  if(role==='courier')return state==='picked_up'?'Custody · Use distinct evidence for delivery or report an incident.':null
  if(!['draft','quoted','failed','confirmed'].includes(state))return null
  const route=pilotRoute(pickup,dropoff)
  if(!route)return 'Dispatch · Review the zone pair before planning.'
  const graph={
    draft:[['quoted','review quote']],
    quoted:[['confirmed','confirm order']],
    failed:[['confirmed','review retry']],
    confirmed:available>0?[['assigned','select an eligible courier']]:[]
  }
  const queue=[{at:state,steps:[]}]
  for(const {at,steps} of queue){
    if(at==='assigned')return 'Dispatch · '+steps.join(' → ')+'. Estimated '+route.minutes+' min on the open grid.'
    for(const [next,label] of graph[at]||[])queue.push({at:next,steps:[...steps,label]})
  }
  return 'Dispatch · No available courier. Refresh capacity before assignment.'
}

if(typeof location!=='undefined' && location.search==='?setup'){
  el('login').hidden=true
  const setup=el('setup')
  setup.hidden=false
  setup.onsubmit=event=>{
    event.preventDefault()
    perform(async()=>{
      const password=setup[1].value
      if(password!==setup[2].value)throw Error('Passwords must match.')
      if(new TextEncoder().encode(password).length>72)throw Error('Use at most 72 bytes.')
      const response=await fetch(base+'/rest/v1/rpc/accept_pilot_invite',{
        method:'POST',headers:{apikey:key,'Content-Type':'application/json'},
        body:JSON.stringify({code:setup[0].value.trim(),new_password:password})
      })
      if(!response.ok||await response.json()!==true)throw Error('Check the invitation code or request a new invitation.')
      setup.reset()
      setup.hidden=true
      history.replaceState(null,'',location.pathname)
      el('login').hidden=false
      el('heading').textContent='Password set. Sign in below.'
    })
  }
}
