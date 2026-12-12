"""Run from repository root with Playwright and Chromium. No network calls."""
from playwright.sync_api import sync_playwright
from pathlib import Path
import os
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("PILOT_BROWSER"),args=['--no-sandbox'])
    for role,actions,button in [('dispatcher',[], 'Create order'),('courier',['create','quote','confirm','assign'],'Pickup'),('finance',['create','quote','confirm','assign','pickup','deliver'],'Record simulated settlement')]:
        page=browser.new_page(viewport={'width':360,'height':800})
        calls=[]
        pages=[]
        def handle(route):
            req=route.request
            url=req.url
            if url.startswith('http://localhost/'):
                return route.fulfill(path=str(Path(url.split('localhost/')[1])))
            if '/auth/' in url: data={'access_token':'fixture','user':{'id':'driver'}}
            elif 'organization_memberships' in url: data=[dict(organization_id='org',role=role)]
            elif 'territories' in url: data=[dict(id='t',name='Pilot')]
            elif 'pilot_available_couriers' in url: data=[]
            elif 'pilot_order_page' in url:
                args=req.post_data_json
                pages.append(args)
                cards=[]
                if actions:
                    cards.append(dict(job='job',seq=len(actions),actions=actions,
                        state={'assign':'assigned','deliver':'delivered'}[actions[-1]],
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
        page.get_by_label('Password').fill('fixture')
        page.get_by_text('Sign in →').click()
        if role=='courier': page.get_by_label('Synthetic evidence').fill('scan01')
        if role=='finance':
            page.get_by_role('button',name='Older',exact=True).click()
            page.get_by_text('SAT-3 → SAT-2').wait_for()
            assert pages[-1]['before_job']=='job'
        page.get_by_role('button',name=button,exact=True).click()
        page.locator('#workspace:not([inert]) nav').first.wait_for()
        assert len(calls)==1
        if role=='finance': assert calls[0]['ticket']=='older'
        assert calls[0]['command']=={'courier':'pickup','finance':'settle','dispatcher':'create'}[role]
        metrics=page.context.new_cdp_session(page).send('Page.getLayoutMetrics')
        assert metrics['cssContentSize']['width']<=360,metrics['cssContentSize']
        print(role,'passed')
        page.close()
    browser.close()
