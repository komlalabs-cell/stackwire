import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chromium} from '../.qa/node_modules/playwright/index.mjs';
import {buildApp} from '../apps/api/dist/app.js';
import {loadConfig} from '../apps/api/dist/config.js';

assert(process.env.NODE_ENV==='test' && !process.env.DATABASE_URL && !process.env.VERCEL);
const {app}=await buildApp({config:loadConfig({adminSecret:randomUUID(),jwtSecret:randomUUID(),resendApiKey:''}),logger:false,inMemoryDb:true});
const browser=await chromium.launch({channel:'chrome'});
try {
  const page=await browser.newPage({permissions:['clipboard-write','clipboard-read']});
  page.setDefaultTimeout(15000);
  await page.route('**/local-api/**',async route=>{
    const r=route.request(),u=new URL(r.url());
    const headers=r.headers();
    const result=await app.inject({method:r.method(),url:u.pathname.slice('/local-api'.length)+u.search,
      headers:{...headers},payload:r.postData()??undefined});
    await route.fulfill({status:result.statusCode,contentType:'application/json',body:result.body});
  });
  const button=name=>page.getByRole('button',{name,exact:true});
  const input=name=>page.getByLabel(name,{exact:true});
  await page.goto('http://127.0.0.1:3000/dashboard',{waitUntil:'networkidle'});
  await page.getByPlaceholder('Email address').fill(randomUUID()+'@example.invalid');
  await page.getByPlaceholder('Password (min 6 chars)').fill(randomUUID());
  await button('Create Free Account').click();
  await page.getByText('Create your first project').waitFor();
  await page.getByText(/Confirmation emails are paused/).waitFor();
  console.log('STUDIO signed in, no false delivery notice');
  for(const [name,category] of [['First client','Business'],['Second client','Store']]){
    await button('New project').click();
    await input('Project name').fill(name);
    await button(category).click();
    await button('Create project').click();
    await button('Copy AI prompt').click();
    await button('Copied').waitFor();
    const prompt=await page.evaluate(()=>navigator.clipboard.readText());
    assert(prompt.includes(name)&&prompt.includes('msb_anon_')&&!prompt.includes('msb_service_'));
    await button('Close dialog').click();
  }
  await page.reload();
  await button('Open First client').waitFor();
  await button('Open Second client').waitFor();
  await button('Store · 1').click();
  assert.equal(await button('Open First client').count(),0);
  await button('Edit details').click();
  await input('Category').fill('Medical');
  await button('Save changes').click();
  await button('Medical · 1').waitFor();
  await page.reload();
  await button('Medical · 1').waitFor();
  console.log('STUDIO creation, safe AI prompt, custom categories and reload passed');
  await page.setViewportSize({width:390,height:844});
  await input('Search projects').fill('first');
  assert.equal(await button('Open Second client').count(),0);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await button('Open First client').click();
  await page.getByRole('heading',{name:'First client',exact:true}).waitFor();
  await button('Connect').click();
  await button('Manage AI access →').click();
  await button('Copy template').click();
  await page.getByText('Copied!',{exact:true}).waitFor();
  const template=await page.evaluate(()=>navigator.clipboard.readText());
  assert(template.includes('<SCOPED_AI_TOKEN>')&&!template.includes('msb_service_'));
  await button('Create schema-only token').click();
  await button('Copy token').waitFor();
  page.once('dialog',d=>d.accept());
  await button('Revoke').click();
  await page.getByText('Access revoked.').waitFor();
  await button('All projects').click();
  await button('Open Second client').waitFor();
  await button('Open First client').waitFor();
  console.log('STUDIO mobile search, workspace and return navigation passed');
}finally{await browser.close();await app.close()}
