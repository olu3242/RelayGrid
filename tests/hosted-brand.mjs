import { chromium } from 'playwright'
import { mkdir } from 'node:fs/promises'
import assert from 'node:assert/strict'

const base = process.env.RELAYGRID_BASE_URL || 'https://relaygrid-staging-eduradiusllc.vercel.app'
const browser = await chromium.launch({ headless: true })
await mkdir('artifacts/brand-qa', { recursive: true })
try {
 for (const width of [390, 768, 1440]) {
  const page = await browser.newPage({viewport:{width,height:900},reducedMotion:'reduce'})
  const response = await page.goto(base,{waitUntil:'networkidle',timeout:45000})
  assert.equal(response?.status(),200,'Landing must return HTTP 200')
  await page.locator('h1').waitFor()
  assert.match(await page.title(),/RelayGrid/i)
  const images=await page.locator('img').evaluateAll(nodes=>nodes.map(img=>({alt:img.alt,complete:img.complete,width:img.naturalWidth})))
  assert.ok(images.length>=5,'Five branded images expected')
  assert.ok(images.every(img=>img.alt && img.complete && img.width>0),'All images must load with alt text')
  const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2)
  assert.equal(overflow,false,'Horizontal overflow at '+width)
  await page.screenshot({path:`artifacts/brand-qa/landing-${width}.png`,fullPage:true})
  if(width===390){
   const deck=page.locator('.deck')
   await deck.scrollIntoViewIfNeeded()
   const next=page.getByRole('button',{name:'Next journey'})
   await next.click()
   assert.ok(await deck.locator('article:not([hidden])').count()>=1,'Carousel must have visible slide')
   await page.getByRole('link',{name:/FAQ/i}).first().click()
   assert.equal(new URL(page.url()).hash,'#faq')
  }
  await page.close()
 }
} finally { await browser.close() }
