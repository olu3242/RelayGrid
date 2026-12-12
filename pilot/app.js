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
el('exit').onclick=()=>location.reload()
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
async function refresh(){
  root.replaceChildren()
  button(root,'Refresh',refresh)
  const memberships=await api('/rest/v1/organization_memberships?select=organization_id,role,organizations(name)')
  const active=memberships.find(m=>m.organization_id===org)||memberships[0]
  if(!active)return add(root,'p','No pilot membership assigned.')
  org=active.organization_id
  const picker=field(root,'Organization',memberships.map(m=>[m.organization_id,m.organizations?.name||m.organization_id]))
  picker.value=org
  picker.onchange=()=>perform(async()=>{org=picker.value;await refresh()})
  const role=active.role
  const dispatch=['admin','owner','dispatcher'].includes(role)
  root.dataset.persona=dispatch?'fleet':role
  el('heading').textContent=dispatch?'Dispatch board':role==='finance'?'Settlement review':role==='courier'?'Courier tasks':'Pilot activity'
  const events=await api('/rest/v1/pilot_events?org=eq.'+org+'&order=seq.asc,job.asc&limit=1000')
  if(events.length>=1000)throw Error('Pilot history limit reached. Actions paused until pagination is enabled.')
  const jobs=Object.groupBy(events,e=>e.job)
  function step(job,revision,command,details={}){
    return async()=>{
      await api('/rest/v1/rpc/pilot_step',{tenant:org,ticket:job,revision,command,details})
      await refresh()
    }
  }
  let roster=[]
  if(dispatch){
    if(Object.values(jobs).some(list=>list.at(-1).state==='confirmed')){
      roster=await api('/rest/v1/rpc/pilot_available_couriers',{tenant:org})
    }
    const territories=await api('/rest/v1/territories?operator_organization_id=eq.'+org+'&status=eq.pilot&city=eq.San%20Antonio')
    const panel=add(root,'section','')
    add(panel,'h2','New simulated order')
    if(!territories.length)add(panel,'p','No pilot territory available.')
    else{
      const territory=field(panel,'Territory',territories.map(t=>[t.id,t.name]))
      const lanes=Array.from({length:9},(_,i)=>['SAT-'+(i+1),'SAT-'+(i+1)])
      const from=field(panel,'Pickup zone',lanes),to=field(panel,'Delivery zone',lanes)
      to.selectedIndex=1
      const ticket=crypto.randomUUID()
      button(panel,'Create order',()=>step(ticket,0,'create',{territory:territory.value,from:from.value,to:to.value})())
    }
  }
  const journal=role==='finance'?await api('/rest/v1/pilot_journal?org=eq.'+org):[]
  let count=0
  for(const [job,list] of Object.entries(jobs)){
    const {state,seq}=list.at(-1)
    const driver=list.findLast(e=>e.action==='assign')?.payload.driver
    if(role==='courier'&&driver!==session.user.id)continue
    count++
    const card=add(root,'article','')
    const {from,to}=list[0].payload
    add(card,'small',job.slice(0,8)+' / '+state.replace('_',' '))
    add(card,'h2',from+' → '+to)
    add(card,'p',list.map(e=>e.action).join(' → '))
    const fee=list.find(e=>e.action==='quote')?.payload.cents
    if(fee)add(card,'p','Simulated fee · $'+(fee/100).toFixed(2))
    if(state==='on_hold'){
      add(card,'p','Delivery paused. The courier retains custody until dispatch reviews the incident.')
      if(dispatch){
        add(card,'p','Incident evidence · '+list.at(-1).payload.proof)
        button(card,'Resume delivery',step(job,seq,'resume'))
        button(card,'Authorize return',step(job,seq,'authorize_return'))
      }
    }
    if(state==='return_authorized'){
      add(card,'p','Return to the pickup zone. Capacity stays reserved until the courier records return evidence.')
    }
    if(dispatch){
      const next={draft:'quote',quoted:'confirm',confirmed:'assign',failed:'retry'}[state]
      if(next){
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
      const proof=field(card,'Synthetic evidence ID · 6–64 letters, digits, _ or -')
      for(const [action,label] of actions)
        button(card,label,()=>step(job,seq,action,{proof:proof.value.trim()})())
    }
    if(role==='finance'&&state==='delivered')button(card,'Record simulated settlement',step(job,seq,'settle'))
    const row=journal.find(r=>r.job===job)
    if(row)add(card,'p','USD cents · Courier '+row.courier+' / Operator '+row.operator_share+' / Platform '+row.platform)
  }
  if(!count)add(root,'p','No jobs in this workspace.')
}
