"""Run from repository root with Playwright and Chromium. No network calls."""
from playwright.sync_api import sync_playwright
from pathlib import Path
import os
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("PILOT_BROWSER"),args=['--no-sandbox'])
    for width in (360,1280):
        landing=browser.new_page(viewport={'width':width,'height':850})
        landing.route('**/*',lambda route:route.fulfill(path=route.request.url.split('localhost/')[-1] or 'index.html'))
        landing.route('https://cdn.jsdelivr.net/**',lambda route:route.abort())
        landing.emulate_media(reduced_motion='reduce' if width==360 else 'no-preference')
        landing.goto('http://localhost/')
        assert landing.locator('h1').inner_text().split()==['Everything','moves','better','together.']
        assert landing.locator('.paths article').count()==4
        deck=landing.locator('.deck')
        for persona in ['personal','business','courier','territory']:
            slide=deck.locator('article:visible')
            assert slide.get_attribute('data-persona')==persona
            slide.scroll_into_view_if_needed()
            slide.locator('img').evaluate('img=>img.decode()')
            assert landing.evaluate('document.documentElement.scrollWidth<=innerWidth')
            deck.get_by_label('Next journey').click()
        deck.press('ArrowLeft')
        assert deck.locator('article:visible').get_attribute('data-persona')=='territory'
        deck.evaluate('''el=>{
          for(const [type,x] of [['touchstart',220],['touchend',40]]){
            const touch=new Touch({identifier:1,target:el,clientX:x,clientY:10})
            el.dispatchEvent(new TouchEvent(type,{touches:[touch],changedTouches:[touch]}))
          }
        }''')
        assert deck.locator('article:visible').get_attribute('data-persona')=='personal'
        landing.locator('.grid').scroll_into_view_if_needed()
        landing.locator('.grid.entered').wait_for()
        animation=landing.locator('.grid article').first.evaluate('el=>getComputedStyle(el).animationName')
        assert animation==('none' if width==360 else 'rise')
        landing.locator('#interest select').select_option(label='Territory operator')
        landing.locator('#interest button').click()
        assert 'Territory operator' in landing.locator('output').inner_text()
        landing.get_by_role('navigation').get_by_text('FAQ').click()
        landing.locator('summary').first.click()
        assert landing.locator('details[open]').count()==1
        assert landing.evaluate('document.documentElement.scrollWidth<=innerWidth')
        landing.get_by_role('navigation').get_by_text('Sign in').click()
        landing.get_by_label('Email').wait_for()
        landing.close()
    for role,actions,button in [('customer',['create','quote'],'Accept quote'),('merchant',['create','quote'],'Repeat order'),('owner',[],'Review holds'),('dispatcher',[], 'Create order'),('courier',['create','quote','confirm','assign'],'Pickup'),('finance',['create','quote','confirm','assign','pickup','deliver'],'Record simulated settlement')]:
        page=browser.new_page(viewport={'width':360,'height':800})
        calls=[]
        pages=[]
        def handle(route):
            req=route.request
            url=req.url
            if url.startswith('https://cdn.jsdelivr.net/'): return route.abort()
            if url.startswith('http://localhost/'):
                return route.fulfill(path=str(Path(url.split('localhost/')[1])))
            if '/auth/' in url: data={'access_token':'fixture','user':{'id':'driver'}}
            elif 'organization_memberships' in url: data=[dict(organization_id='org',role=role)]
            elif 'territories' in url: data=[dict(id='t',name='Pilot')]
            elif 'pilot_overview' in url: data=dict(total=2,waiting=0,held=0,delivered=0,settled=2,volume=2474)
            elif 'pilot_available_couriers' in url: data=[]
            elif 'pilot_order_page' in url or 'pilot_my_orders' in url:
                args=req.post_data_json
                pages.append(args)
                cards=[]
                if actions:
                    cards.append(dict(job='job',seq=len(actions),actions=actions,
                        state={'quote':'quoted','assign':'assigned','deliver':'delivered'}[actions[-1]],
                        driver='driver',pickup='SAT-1',dropoff='SAT-2',cents=1001))
                if role=='finance':
                    cards[0]['created_at']='2026-01-01T12:00:00.123456+00:00'
                    if args['before_job']:
                        cards[0]['job']='older'
                        cards[0]['pickup']='SAT-3'
                data=dict(orders=cards,has_more=role=='finance' and args['before_job'] is None)
            elif 'rpc/' in url:
                calls.append(req.post_data_json)
                data='ok'
            else: data=[]
            route.fulfill(json=data,headers={'Access-Control-Allow-Origin':'*'})
        page.route('**/*',handle)
        page.set_default_timeout(3000)
        page.goto('http://localhost/pilot/index.html')
        page.get_by_label('Email').fill('test@example.org')
        page.get_by_label('Password',exact=True).fill('fixture')
        page.get_by_text('Sign in →').click()
        if role=='courier': page.get_by_label('Synthetic evidence').fill('scan01')
        if role=='finance':
            page.get_by_role('button',name='Older',exact=True).click()
            page.get_by_text('SAT-3 → SAT-2').wait_for()
            assert pages[-1]['before_job']=='job'
        page.get_by_role('button',name=button,exact=True).click()
        page.locator('#workspace:not([inert]) nav').first.wait_for()
        if role=='owner':
            assert pages[-1]['wanted_state']=='on_hold'
            assert not calls
            assert page.get_by_text('Simulated volume $24.74').is_visible()
        else: assert len(calls)==1
        if role=='finance': assert calls[0]['ticket']=='older'
        if role!='owner': assert calls[0]['command']=={'customer':'confirm','merchant':'create','courier':'pickup','finance':'settle','dispatcher':'create'}[role]
        if role=='merchant':
            page.locator('summary').first.click()
            page.get_by_label('Zone pairs').fill('SAT-1,SAT-2\nSAT-2,SAT-3')
            page.get_by_text('Submit batch').click()
            page.get_by_text('2 orders submitted for quotes.').wait_for()
            assert len(calls[-1]['items'])==2
        metrics=page.context.new_cdp_session(page).send('Page.getLayoutMetrics')
        assert metrics['cssContentSize']['width']<=360,metrics['cssContentSize']
        print(role,'passed')
        page.close()
    browser.close()
