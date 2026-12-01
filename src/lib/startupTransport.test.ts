import assert from 'node:assert/strict';
import { resilientFetch } from './supabase';
const original=globalThis.fetch;
try {
 let calls=0;
 globalThis.fetch=async()=>{calls++; await new Promise(r=>setTimeout(r,5)); return new Response('{"role":"pompiste"}',{headers:{'content-type':'application/json'}});};
 const url='https://test.invalid/rest/v1/rpc/get_my_role';
 const options={method:'POST',headers:{Authorization:'Bearer test-only'},body:'{}'};
 const [a,b]=await Promise.all([resilientFetch(url,options),resilientFetch(url,options)]);
 assert.equal(calls,1); assert.deepEqual(await a.json(),await b.json());
 await Promise.all([resilientFetch(url,options),resilientFetch(url,{...options,headers:{Authorization:'Bearer different-test-user'}})]);
 assert.equal(calls,3); // distinct authentication scope never shares results
 globalThis.fetch=async()=>{calls++; return new Response('{"code":"PGRST202"}',{status:404});};
 assert.equal((await resilientFetch(url,options)).status,404);
 globalThis.fetch=async()=>{calls++; return new Response('unavailable',{status:503});};
 const before=calls;
 await assert.rejects(resilientFetch(url,options),/503/);
 await assert.rejects(resilientFetch(url,options),/503/);
 await assert.rejects(resilientFetch(url,options),/cooling down/);
 assert.equal(calls-before,2); // no transport replay and no network while circuit open
 console.log('PASS transport response cloning, role deduplication, auth isolation, RPC absence and shared outage circuit');
} finally {globalThis.fetch=original;}
