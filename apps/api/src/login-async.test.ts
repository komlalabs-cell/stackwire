import {expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import {hashPassword,verifyLoginPassword} from './utils/crypto.js';

it('checks existing password hashes asynchronously and rejects wrong or disabled credentials', async()=>{
  const password=randomUUID();
  const stored=hashPassword(password);
  const results=await Promise.all([
    verifyLoginPassword(password,stored),
    verifyLoginPassword(randomUUID(),stored),
    verifyLoginPassword(password,'disabled'),
    verifyLoginPassword(password,stored.slice(0,-2))
  ]);
  expect(results).toEqual([true,false,false,false]);
});
