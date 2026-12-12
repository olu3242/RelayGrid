import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const html=readFileSync('index.html','utf8')
const css=readFileSync('design/tokens.css','utf8')
test('RelayGrid landing has five image placements',()=>{
 const images=[...html.matchAll(/<img\b[^>]*>/g)].map(m=>m[0])
 assert.ok(images.length>=5,'Expected hero and persona journey imagery')
 for(const img of images){
  assert.match(img,/\balt="[^"]+"/,'Every image needs descriptive alt text')
  assert.match(img,/\bsrc="(?:data:image\/webp;base64,|\/assets\/)/,'Image must be embedded or served locally')
 }
})
test('brand wordmark and original message remain',()=>{
 assert.match(html,/relaygrid\./i)
 assert.match(html,/Everything\s*(?:<br[^>]*>\s*)?moves better/i)
})
test('landing preserves interactive carousel and reduced motion',()=>{
 assert.match(html,/class="controls/)
 assert.match(html,/prefers-reduced-motion/)
 assert.match(html,/<script/)
})
test('canonical brand palette is available',()=>{
 for(const hex of ['#101010','#B8F53C','#F5F5F0'])
  assert.ok(css.toLowerCase().includes(hex.toLowerCase()),'Missing '+hex)
})
