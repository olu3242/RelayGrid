"""Run from repository root with Playwright and Chromium. No network calls."""
from playwright.sync_api import sync_playwright
from pathlib import Path
import os
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("PILOT_BROWSER"),args=['--no-sandbox'])
    for role,actions,button in [('dispatcher',[], 'Create order'),('courier',['create','quote','confirm','assign'],'Pickup'),('finance',['create','quote','confirm','assign','pickup','deliver'],'Record simulated settlement')]:
        page=browser.new_page(viewport={'width':360,'height':800})
        calls=[]
        def handle(route):
            req=route.request
            url=req.url
            if url.startswith('http://localhost/'):
                return route.fulfill(path=str(Path(url.split('localhost/')[1])))
            if '/auth/' in url: data={'access_token':'fixture','user':{'id':'driver'}}
            elif 'organization_memberships' in url: data=[dict(organization_id='org',role=role)]
            elif 'territories' in url: data=[dict(id='t',name='Pilot')]
            elif 'pilot_order_page' in url:
                cards=[]
                if actions:
                    cards.append(dict(job='job',seq=len(actions),actions=actions,
                        state={'assign':'assigned','deliver':'delivered'}[actions[-1]],
                        driver='driver',pickup='SAT-1',dropoff='SAT-2',cents=1001))
                data=dict(orders=cards,has_more=False)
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
        page.get_by_role('button',name=button,exact=True).click()
        page.wait_for_function("!document.querySelector('#workspace').inert")
        assert calls[0]['command']=={'courier':'pickup','finance':'settle','dispatcher':'create'}[role]
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        print(role,'passed')
        page.close()
    browser.close()
