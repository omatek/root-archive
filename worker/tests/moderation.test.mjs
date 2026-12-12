import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {Miniflare, convertV4MiniflareOptions, Response as MiniflareResponse} from 'miniflare';
import {generateKeyPair, exportJWK, SignJWT} from 'jose';
import {createHash} from 'node:crypto';
import {CONTRIBUTOR_AUTHORIZATION} from '../../site/js/contributor-authorization.mjs';
import {CONTRIBUTOR_PRIVACY_CONSENT} from '../../site/js/contributor-privacy-consent.mjs';

// Real local workerd, D1 and R2 emulation. Google, Access and Turnstile are
// signed/offline fixtures; no request may reach a real third-party service.
const moderationConfig=JSON.parse(readFileSync(new URL('../wrangler.moderation.jsonc',import.meta.url),'utf8').replace(/^\s*\/\/.*$/gm,''));
// Exercise the configured hostname in local workerd; outbound identity calls stay mocked.
const adminOrigin = moderationConfig.vars.ADMIN_ORIGIN;
const publicOrigin = 'https://api.example.invalid';
const studentOrigin = 'https://archive.example.invalid';
const issuer = 'https://fixture.cloudflareaccess.com';
const actor = 'root@example.invalid';
const studentEmail = 'synthetic@std.aum.edu.jo';
const [course, otherCourse] = JSON.parse(readFileSync(new URL('../../site/courses.json', import.meta.url)));
const {privateKey, publicKey} = await generateKeyPair('RS256');
const {privateKey: wrongKey} = await generateKeyPair('RS256');
const jwks = {keys:[{...await exportJWK(publicKey), kid:'moderation-fixture', alg:'RS256', use:'sig'}]};
const testWindowStart=Date.now()-60000;
const baseBindings = {
  ADMIN_ORIGIN:adminOrigin, PUBLIC_API_ORIGIN:publicOrigin, ALLOWED_ORIGIN:studentOrigin, SITE_ORIGIN:studentOrigin,
  ACCESS_ISSUER:issuer, ACCESS_AUD:'synthetic-admin-app', ADMIN_EMAILS:actor,
  GOOGLE_CLIENT_ID:'synthetic-google-app', TURNSTILE_SECRET:'synthetic-turnstile',
  STAGING_STUDENT_EMAILS:studentEmail,
  SUBMISSIONS_ENABLED:'true', CLEANUP_ENABLED:'true',
  STAGING_SUBMISSIONS_OPENS_AT:new Date(testWindowStart).toISOString(),
  STAGING_SUBMISSIONS_CLOSES_AT:new Date(testWindowStart+3600000).toISOString(),
};
let mf, db, bucket, turnstileSuccess=true;
let outbound=[];
const sign = (claims={}, key=privateKey) => new SignJWT({iat:Math.floor(Date.now()/1000), exp:Math.floor(Date.now()/1000)+3600,
  sub:'synthetic-identity', ...claims}).setProtectedHeader({alg:'RS256',kid:'moderation-fixture'}).sign(key);
const adminToken = (patch={}, key) => sign({iss:issuer,aud:baseBindings.ACCESS_AUD,email:actor,...patch},key);
const studentToken = (patch={}, key) => sign({iss:'https://accounts.google.com',aud:baseBindings.GOOGLE_CLIENT_ID,
  email:studentEmail,hd:'std.aum.edu.jo',email_verified:true,...patch},key);
async function dispatch(request) {
  const body = ['GET','HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();
  return mf.dispatchFetch(request.url,{method:request.method,headers:Object.fromEntries(request.headers),body,redirect:request.redirect});
}
async function admin(path, {method='GET',body,jwt,headers={}}={}) {
  const requestHeaders = {'Cf-Access-Jwt-Assertion':jwt ?? await adminToken(),...headers};
  if (!['GET','HEAD'].includes(method)) Object.assign(requestHeaders,{Origin:adminOrigin,'X-Requested-With':'root-admin'});
  if (body !== undefined && !(body instanceof FormData)) {
    requestHeaders['Content-Type']='application/json'; body=JSON.stringify(body);
  }
  return dispatch(new Request(`${adminOrigin}${path}`,{method,headers:requestHeaders,body}));
}
const read = async response => {
  assert.equal(response.status,200,await response.clone().text());
  return response.json();
};
const form = (patch={}) => {
  const data = new FormData();
  for (const [k,v] of Object.entries({course_id:course.id,type:'Summary',title:'Synthetic academic material',semester:'Fall 2026',
    turnstile_token:'synthetic-challenge',declaration_accepted:'true',declaration_version:CONTRIBUTOR_AUTHORIZATION.version,
    privacy_consent_accepted:'true',privacy_consent_version:CONTRIBUTOR_PRIVACY_CONSENT.version,
    file:new File(['%PDF-original'], 'original.pdf',{type:'application/pdf'}),...patch})) {
    if(v !== undefined) data.set(k,v);
  }
  return data;
};
async function submit(patch={}, jwt) {
  return dispatch(new Request(`${publicOrigin}/submit`,{method:'POST',headers:{Origin:studentOrigin,
    Authorization:`Bearer ${jwt ?? await studentToken()}`},body:form(patch)}));
}
async function create(patch={}) {
  const response=await submit(patch);
  assert.equal(response.status,201,await response.clone().text());
  const result=await response.json();
  assert.deepEqual(Object.keys(result).sort(),['submission_id','success']);
  assert.match(result.submission_id,/^[a-f0-9-]{36}$/);
  return read(await admin(`/admin/api/submissions/${result.submission_id}`));
}
async function action(record, name, patch={}) {
  const s=record.submission;
  return admin(`/admin/api/submissions/${s.id}/${name}`,{method:'POST',body:{version:s.version,...patch}});
}
const publicDownload = (id,method='GET') => dispatch(new Request(`${publicOrigin}/download/${id}`,{method}));
const publicCatalog = async () => read(await dispatch(new Request(`${publicOrigin}/resources`)));
async function cleanup() {return read(await admin('/admin/api/cleanup',{method:'POST',body:{}}));}
async function replacement(record, bytes='%PDF-cleaned', name='cleaned.pdf', mime='application/pdf') {
  const data = new FormData(); data.set('version',String(record.submission.version));
  data.set('file',new File([bytes],name,{type:mime}));
  return admin(`/admin/api/submissions/${record.submission.id}/revisions`,{method:'POST',body:data});
}

// A new isolated local store per file; all tests in this file run serially.
test.before(async () => {
  mf=new Miniflare(convertV4MiniflareOptions({unsafeTriggerHandlers:true,workers:[{
    name:'moderation', modules:true,
    scriptPath:new URL('../.wrangler/moderation-dist/moderation.js',import.meta.url).pathname,
    compatibilityDate:moderationConfig.compatibility_date, bindings:baseBindings,
    d1Databases:{DB:'local-private-moderation'},r2Buckets:{PRIVATE_FILES:'local-private-files'},
    serviceBindings:{ASSETS:async () => new MiniflareResponse('<!doctype html><title>Private portal fixture</title>',{headers:{'Content-Type':'text/html'}})},
    outboundService:async request => {
      const url=new URL(request.url); outbound.push(url.origin+url.pathname);
      if(url.href===`${issuer}/cdn-cgi/access/certs` || url.href==='https://www.googleapis.com/oauth2/v3/certs') {
        return new MiniflareResponse(JSON.stringify(jwks),{headers:{'Content-Type':'application/json'}});
      }
      if(url.href==='https://challenges.cloudflare.com/turnstile/v0/siteverify') {
        assert.equal(request.method,'POST');
        const data=new URLSearchParams(await request.text());
        assert.equal(data.get('secret'),baseBindings.TURNSTILE_SECRET);
        return new MiniflareResponse(JSON.stringify({success:turnstileSuccess}),{headers:{'Content-Type':'application/json'}});
      }
      throw new Error(`Unexpected external request: ${url.origin}${url.pathname}`);
    },
  }]}));
  db=await mf.getD1Database('DB'); bucket=await mf.getR2Bucket('PRIVATE_FILES');
  for (const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(n=>n.endsWith('.sql')).sort()) {
    const migration=readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8').replace(/^\s*--.*$/gm,'');
    // Trigger bodies stay on one line; only statement-ending newlines split SQL.
    for(const sql of migration.split(/;\s*(?:\n|$)/).map(x=>x.trim()).filter(Boolean)) await db.prepare(sql).run();
  }
  await db.prepare('CREATE TABLE d1_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)').run();
  await db.prepare('INSERT INTO d1_migrations VALUES (?,?)')
    .bind('0006_resource_download_analytics.sql','2026-11-25 09:15:00').run();
});
test.beforeEach(async () => {
  await db.batch(['DELETE FROM quiz_audit','DELETE FROM quiz_revisions','DELETE FROM quizzes','DELETE FROM study_guide_audit','DELETE FROM study_guide_revisions','DELETE FROM study_guides','DELETE FROM operator_imports','DELETE FROM contributor_authorizations','DELETE FROM moderation_audit','DELETE FROM resources','DELETE FROM file_revisions','DELETE FROM submissions'].map(sql=>db.prepare(sql)));
  await db.prepare('UPDATE cleanup_state SET cursor=NULL,version=1 WHERE singleton=1').run();
  const listed=await bucket.list();
  if(listed.objects.length) await bucket.delete(listed.objects.map(o=>o.key));
  turnstileSuccess=true;outbound=[];
});
test.after(async () => {await mf?.dispose();});

const documentNavigation = {'Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document','Accept':'text/html'};
// Miniflare's fetch transport rewrites Sec-Fetch-Mode. Use the bundled Worker
// directly for Fetch Metadata cases so it receives the browser headers verbatim.
const requestPortal = (path, headers, method='GET') => invokeNode(new Request(adminOrigin+path,{headers,method}), {
  ASSETS:{fetch:() => new Response('<!doctype html><title>Private portal fixture</title>')},
});

test('rejected portal navigations offer an explicit Access reset with a fixed return to the portal',async () => {
  const now=Math.floor(Date.now()/1000);
  const cases=[
    ['/?returnTo=https://untrusted.invalid/', {}],
    ['/index.html?returnTo=%22%3E%3Cscript%3E&redirect=//untrusted.invalid', {'Cf-Access-Jwt-Assertion':await adminToken({exp:now-60})}],
    ['/', {'Cf-Access-Jwt-Assertion':await adminToken({iat:now-90000})}],
  ];
  for(const [path,headers] of cases) {
    const response=await requestPortal(path,{...documentNavigation,...headers});
    assert.equal(response.status,401);
    assert.equal(response.headers.get('Location'),null);
    assert.equal(response.headers.get('Refresh'),null);
    assert.match(response.headers.get('Content-Type'),/^text\/html/);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    assert.match(response.headers.get('Content-Security-Policy'),/default-src 'none'; frame-ancestors 'none'/);
    assert.equal(response.headers.get('Referrer-Policy'),'no-referrer');
    const html=await response.text();
    assert.doesNotMatch(html,/untrusted\.invalid|Private portal fixture|<script|http-equiv|\bsrc=/i);
    const links=[...html.matchAll(/href="([^"]+)"/g)];
    assert.equal(links.length,1);
    const reset=new URL(links[0][1],adminOrigin);
    assert.equal(reset.origin,adminOrigin);
    assert.equal(reset.pathname,'/cdn-cgi/access/logout');
    assert.deepEqual([...reset.searchParams],[['returnTo',adminOrigin+'/']]);
  }
  for(const path of ['/','/index.html']) {
    const valid=await requestPortal(path,{...documentNavigation,'Cf-Access-Jwt-Assertion':await adminToken()});
    assert.equal(valid.status,200);
    assert.match(await valid.text(),/Private portal fixture/);
  }
  const denied=await requestPortal('/',{...documentNavigation,'Cf-Access-Jwt-Assertion':await adminToken({email:studentEmail})});
  assert.equal(denied.status,403);
  assert.deepEqual(await denied.json(),{success:false,error:'This identity is not an administrator.'});
});

test('only top-level portal GET navigations receive the recovery page',async () => {
  const cases=[
    ['/', 'GET', {Accept:'text/html'}],
    ['/', 'GET', {...documentNavigation,'Sec-Fetch-Mode':'same-origin'}],
    ['/', 'GET', {...documentNavigation,'Sec-Fetch-Dest':'iframe'}],
    ['/', 'HEAD', documentNavigation],
    ['/', 'POST', documentNavigation],
    ['/js/admin.mjs', 'GET', documentNavigation],
    ['/admin/api/session', 'GET', documentNavigation],
    ['/admin/api/submissions/12345678-1234-4123-8123-123456789abc/files/12345678-1234-4123-8123-123456789abc', 'GET', documentNavigation],
    ['/admin/api/cleanup', 'POST', documentNavigation],
  ];
  for(const [path,method,headers] of cases) {
    const response=await requestPortal(path,headers,method);
    assert.equal(response.status,401,path);
    assert.equal(response.headers.get('Location'),null);
    assert.match(response.headers.get('Content-Type'),/^application\/json/);
    if(method!=='HEAD') assert.deepEqual(await response.json(),{success:false,error:'Administrator sign-in is required.'});
  }
  const invalid=await requestPortal('/admin/api/session',{'Cf-Access-Jwt-Assertion':await adminToken({exp:Math.floor(Date.now()/1000)-60})});
  assert.equal(invalid.status,401);
  assert.deepEqual(await invalid.json(),{success:false,error:'Administrator session is invalid or expired. Sign in again.'});
  const unauthorized=await requestPortal('/admin/api/session',{'Cf-Access-Jwt-Assertion':await adminToken({email:studentEmail})});
  assert.equal(unauthorized.status,403);
  assert.deepEqual(await unauthorized.json(),{success:false,error:'This identity is not an administrator.'});
});

test('all admin API, static, file and alternate-host boundaries independently require Access and allowlist authorization',async () => {
  const paths=['/','/index.html','/styles.css','/js/admin.mjs','/js/image-editor.mjs',
    '/assets/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2','/admin/api/session',
    '/admin/api/courses','/admin/api/analytics','/admin/api/submissions','/admin/api/submissions/12345678-1234-4123-8123-123456789abc',
    '/admin/api/submissions/12345678-1234-4123-8123-123456789abc/files/12345678-1234-4123-8123-123456789abc'];
  for(const path of paths) for(const method of ['GET','HEAD']) {
    const response=await dispatch(new Request(adminOrigin+path,{method}));
    assert.equal(response.status,401,`${path}: ${await response.text()}`);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
  }
  const valid=await adminToken();
  for(const host of [publicOrigin,'https://moderation.workers.dev','https://preview.pages.dev',
    'https://admin.rootamman.com','https://admin-staging.rootamman.com',adminOrigin+'.attacker.invalid']) for(const path of paths) {
    const denied=await dispatch(new Request(host+path,{headers:{'Cf-Access-Jwt-Assertion':valid}}));
    assert.equal(denied.status,404);
  }
  const now=Math.floor(Date.now()/1000);
  for(const jwt of [
    await adminToken({exp:now-60}),await adminToken({aud:'another-app'}),await adminToken({iss:'https://attacker.cloudflareaccess.com'}),
    await adminToken({iat:now+3600}),await adminToken({iat:now-90000}),await adminToken({},wrongKey),
    await studentToken(), 'a.b.c',
  ]) assert.equal((await admin('/admin/api/session',{jwt})).status,401);
  assert.equal((await admin('/admin/api/session',{jwt:await adminToken({email:studentEmail})})).status,403);
  assert.deepEqual(await read(await admin('/admin/api/session')),{email:actor});
  const staticResponse=await admin('/'); assert.equal(staticResponse.status,200);
  assert.match(staticResponse.headers.get('Content-Security-Policy'),/object-src 'none'/);
  assert.equal(staticResponse.headers.get('Access-Control-Allow-Origin'),null);
  const certRequests = outbound.filter(url => url === `${issuer}/cdn-cgi/access/certs`).length;
  assert.ok(certRequests > 0, 'the public verification keys were retrieved');
  assert.equal((await admin('/admin/api/session')).status,200);
  assert.equal((await admin('/admin/api/session',{jwt:await adminToken({email:studentEmail})})).status,403);
  assert.equal((await admin('/admin/api/session',{jwt:await adminToken({exp:now-60})})).status,401);
  assert.equal(outbound.filter(url => url === `${issuer}/cdn-cgi/access/certs`).length,certRequests,
    'cached public keys avoid repeated cert fetches without caching identity or authorization');
});

test('configured administrator hostname fails closed until issuer, audience and explicit allowlist are complete',async () => {
  for(const overrides of [{ADMIN_EMAILS:''},{ADMIN_EMAILS:'*'},{ACCESS_ISSUER:''},{ACCESS_AUD:''}]) {
    for(const path of ['/','/js/admin.mjs','/admin/api/session']) {
      const response=await invokeNode(new Request(adminOrigin+path),overrides);
      assert.equal(response.status,503);
      assert.match(response.headers.get('Cache-Control'),/no-store/);
    }
  }
});

test('CSRF rejects foreign origins, missing custom headers and cross-site browser requests',async () => {
  const jwt=await adminToken();
  for(const headers of [
    {Origin:'https://attacker.invalid','X-Requested-With':'root-admin'},
    {Origin:adminOrigin},
    {'X-Requested-With':'root-admin'},
    {Origin:adminOrigin,'X-Requested-With':'root-admin','Sec-Fetch-Site':'cross-site'},
  ]) {
    const response=await dispatch(new Request(adminOrigin+'/admin/api/cleanup',{method:'POST',headers:{
      'Cf-Access-Jwt-Assertion':jwt,'Content-Type':'application/json',...headers},body:'{}'}));
    assert.equal(response.status,403);
  }
  assert.equal((await dispatch(new Request(publicOrigin+'/admin/api/cleanup',{method:'OPTIONS',headers:{Origin:adminOrigin}}))).status,404);
});

test('student submission requires signed eligible Google identity, exact origin and successful Turnstile',async () => {
  assert.equal((await dispatch(new Request(publicOrigin+'/submit',{method:'POST',headers:{Origin:studentOrigin},body:form()}))).status,401);
  for(const patch of [{email:'synthetic@gmail.com'},{hd:'aum.edu.jo'},{email_verified:false},{aud:'wrong'},
    {exp:Math.floor(Date.now()/1000)-60}]) {
    assert.ok([401,403].includes((await submit({},await studentToken(patch))).status));
  }
  const foreign=await dispatch(new Request(publicOrigin+'/submit',{method:'POST',headers:{Origin:'https://attacker.invalid',
    Authorization:`Bearer ${await studentToken()}`},body:form()}));
  assert.equal(foreign.status,403);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,0);
  turnstileSuccess=false; assert.equal((await submit()).status,403);turnstileSuccess=true;
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,0);
  assert.deepEqual((await publicCatalog()).resources,[]);
  for(const file of [new File(['%PDF-no'],'x.exe',{type:'application/pdf'}),new File(['bad'],'x.pdf',{type:'application/pdf'}),
    new File(['%PDF-no'],'x.pdf',{type:'text/html'})]) assert.equal((await submit({file})).status,400);
  for(const patch of [{title:'<script>x</script>'},{title:'line\nbreak'},{course_id:'9999999'},{type:'Past Paper'}]) assert.equal((await submit(patch)).status,400);
  const accepted=await create({semester:undefined});assert.equal(accepted.submission.semester,'');
  assert.equal(outbound.some(x=>x.includes('github.com')),false,'private path never creates a PR');
});

test('staging account allowlist gates verification and submission; pause prevents all D1/R2 writes',async () => {
  const jwt=await studentToken();
  const request=path=>new Request(publicOrigin+path,{method:'POST',headers:{Origin:studentOrigin,
    Authorization:`Bearer ${jwt}`},...(path==='/submit'?{body:form()}: {})});
  for(const allowlist of [undefined, '', 'other@std.aum.edu.jo']) {
    for(const path of ['/auth/verify','/submit']) {
      assert.equal((await invokeNode(request(path),{STAGING_STUDENT_EMAILS:allowlist})).status,allowlist ? 403 : 503);
    }
  }
  assert.equal((await invokeNode(request('/auth/verify'),{STAGING_STUDENT_EMAILS:` ${studentEmail.toUpperCase()} `})).status,200);
  assert.equal((await submit({},await studentToken({email:'other@std.aum.edu.jo'}))).status,403);
  assert.equal((await invokeNode(request('/submit'),{SUBMISSIONS_ENABLED:'false'})).status,503);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM file_revisions').first()).n,0);
  assert.equal((await bucket.list()).objects.length,0);
});

test('server cutoff fails closed independently of enabled flag and prevents upload intents',async()=>{
  const {stagingSubmissionWindowOpen}=await import('../.wrangler/moderation-dist/moderation.js');
  const opens=Date.now(),closes=opens+3600000;
  const window={SUBMISSIONS_ENABLED:'true',STAGING_SUBMISSIONS_OPENS_AT:new Date(opens).toISOString(),
    STAGING_SUBMISSIONS_CLOSES_AT:new Date(closes).toISOString()};
  assert.equal(stagingSubmissionWindowOpen(window,opens-1),false);
  assert.equal(stagingSubmissionWindowOpen(window,opens),true);
  assert.equal(stagingSubmissionWindowOpen(window,closes-1),true);
  assert.equal(stagingSubmissionWindowOpen(window,closes),false);
  assert.equal(stagingSubmissionWindowOpen(window,closes+1),false);
  assert.equal(stagingSubmissionWindowOpen({...window,SUBMISSIONS_ENABLED:'false'},opens),false);
  const jwt=await studentToken();
  for(const patch of [
    {STAGING_SUBMISSIONS_OPENS_AT:undefined}, {STAGING_SUBMISSIONS_CLOSES_AT:''},
    {STAGING_SUBMISSIONS_CLOSES_AT:'invalid'},
    {STAGING_SUBMISSIONS_OPENS_AT:new Date(opens-7200000).toISOString(),STAGING_SUBMISSIONS_CLOSES_AT:new Date(opens-3600000).toISOString()},
    {STAGING_SUBMISSIONS_OPENS_AT:new Date(opens+60000).toISOString(),STAGING_SUBMISSIONS_CLOSES_AT:new Date(opens+120000).toISOString()},
    {STAGING_SUBMISSIONS_OPENS_AT:new Date(opens-1000).toISOString(),STAGING_SUBMISSIONS_CLOSES_AT:new Date(opens+3600000).toISOString()},
  ]) {
    const response=await invokeNode(new Request(publicOrigin+'/submit',{method:'POST',headers:{Origin:studentOrigin,
      Authorization:`Bearer ${jwt}`},body:form()}),patch);
    assert.equal(response.status,503);
  }
  // Advance the request clock inside the mocked Siteverify response. This
  // proves a request admitted before cutoff cannot create an intent afterwards,
  // without sleeps, a running operator process, or any hosted fault injection.
  const originalNow=Date.now;let requestNow=originalNow();const cutoff=requestNow+60000;
  Date.now=()=>requestNow;
  try {
    const response=await invokeNode(new Request(publicOrigin+'/submit',{method:'POST',headers:{Origin:studentOrigin,
      Authorization:`Bearer ${jwt}`},body:form()}),{
      STAGING_SUBMISSIONS_OPENS_AT:new Date(requestNow).toISOString(),STAGING_SUBMISSIONS_CLOSES_AT:new Date(cutoff).toISOString(),
    },()=>{requestNow=cutoff;});
    assert.equal(response.status,503);
  } finally {Date.now=originalNow;}
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM file_revisions').first()).n,0);
  assert.equal((await bucket.list()).objects.length,0);
});

test('explicit production mode retains Google, origin, Turnstile, declaration and pause gates without staging-only limits',async()=>{
  const production = {CONTRIBUTOR_MODE:'production', STAGING_STUDENT_EMAILS:'',
    STAGING_SUBMISSIONS_OPENS_AT:'', STAGING_SUBMISSIONS_CLOSES_AT:''};
  const request = async (path='/submit', claims={}, origin=studentOrigin, patch={}) => new Request(publicOrigin+path,
    {method:'POST', headers:{Origin:origin, Authorization:`Bearer ${await studentToken(claims)}`},
      ...(path==='/submit' ? {body:form(patch)} : {})});
  assert.equal((await invokeNode(await request('/auth/verify',{email:'another@std.aum.edu.jo'}),production)).status,200);
  for (const claims of [{aud:'wrong'},{hd:'aum.edu.jo'},{email:'x@gmail.com'},{email_verified:false},
    {exp:Math.floor(Date.now()/1000)-60}]) {
    assert.ok([401,403].includes((await invokeNode(await request('/submit',claims),production)).status));
  }
  assert.equal((await invokeNode(await request('/submit',{},'https://attacker.invalid'),production)).status,403);
  assert.equal((await invokeNode(await request(),{...production,SUBMISSIONS_ENABLED:'false'})).status,503);
  assert.equal((await invokeNode(await request(),{...production,CONTRIBUTOR_MODE:'prod'})).status,503);
  turnstileSuccess=false;
  assert.equal((await invokeNode(await request(),production)).status,403);
  turnstileSuccess=true;
  assert.equal((await invokeNode(await request('/submit',{},studentOrigin,{declaration_accepted:undefined}),production)).status,400);
  assert.equal((await invokeNode(await request('/submit',{},studentOrigin,{privacy_consent_accepted:undefined}),production)).status,400);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,0);
  assert.equal((await bucket.list()).objects.length,0);
  const accepted=await invokeNode(await request('/submit',{email:'another@std.aum.edu.jo'}),production);
  assert.equal(accepted.status,201,await accepted.clone().text());
  const {submission_id:id}=await accepted.json();
  assert.equal((await db.prepare('SELECT contributor_email FROM contributor_authorizations WHERE submission_id=?').bind(id).first()).contributor_email,'another@std.aum.edu.jo');
  assert.equal((await publicDownload(id)).status,404);
  assert.deepEqual((await publicCatalog()).resources,[]);
});

test('pending and replacement revisions stay private; only selected approved snapshot appears anonymously',async () => {
  let record=await create();const id=record.submission.id;
  assert.equal(record.submission.status,'pending');assert.equal(record.submission.contributor_email,studentEmail);
  assert.equal((await publicDownload(id)).status,404);assert.deepEqual((await publicCatalog()).resources,[]);
  const revision=record.revisions[0];
  assert.equal(revision.id,record.submission.original_revision_id);assert.equal(revision.status,'ready');
  for(const host of [publicOrigin,'https://moderation.workers.dev']) {
    assert.equal((await dispatch(new Request(host+`/admin/api/submissions/${id}/files/${revision.id}`))).status,404);
  }
  assert.equal((await dispatch(new Request(adminOrigin+`/admin/api/submissions/${id}/files/${revision.id}`))).status,401);
  const original=await admin(`/admin/api/submissions/${id}/files/${revision.id}`);
  assert.equal(original.status,200);assert.equal(await original.text(),'%PDF-original');
  assert.match(original.headers.get('Content-Disposition'),/^attachment/);
  assert.match(original.headers.get('Content-Security-Policy'),/sandbox/);
  record=await read(await action(record,'review'));assert.equal(record.submission.status,'under_review');
  record=await read(await action(record,'metadata',{course_id:course.id,type:'Notes',title:'Cleaned academic material',semester:'',contributor:null}));
  record=await read(await replacement(record));
  assert.notEqual(record.submission.candidate_revision_id,record.submission.original_revision_id);
  assert.equal((await publicDownload(id)).status,404);
  const publishVersion=record.submission.version;
  record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  assert.equal(record.submission.status,'published');
  assert.equal(record.submission.version,publishVersion+1);
  const resources=(await publicCatalog()).resources;assert.equal(resources.length,1);
  assert.deepEqual(Object.keys(resources[0]).sort(),['asset_url','contributor','course_id','created_at','id','semester','title','type']);
  assert.equal(resources[0].asset_url,`${publicOrigin}/download/${id}`);
  assert.equal(JSON.stringify(resources).includes(studentEmail),false);
  assert.equal(JSON.stringify(resources).includes('private/v1/'),false);
  const download=await publicDownload(id);assert.equal(download.status,200);assert.equal(await download.text(),'%PDF-cleaned');
  assert.equal(download.headers.get('Content-Type'),'application/pdf');
  for(const header of ['Cache-Control','CDN-Cache-Control','Cloudflare-CDN-Cache-Control']) assert.match(download.headers.get(header),/no-store/);
  assert.equal(download.headers.get('X-Content-Type-Options'),'nosniff');
  assert.equal(download.headers.get('Access-Control-Allow-Origin'),'*');
  assert.equal((await publicDownload(id,'HEAD')).status,200);
  const retry=await admin(`/admin/api/submissions/${id}/approve`,{method:'POST',body:{version:publishVersion,revision_id:record.submission.candidate_revision_id}});
  assert.equal(retry.status,200);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM moderation_audit WHERE action='submission_approved'").first()).n,1);
  assert.ok(record.audit.some(a=>a.action==='file_replaced' && a.actor===actor));
  await cleanup();
  assert.equal((await bucket.list()).objects.length,1,'unnecessary original is deleted after selected revision publication');
});

test('F-01 anonymous GET/HEAD use only resource identity and trusted extension, never source filenames',async () => {
  const formats=[['pdf','application/pdf','%PDF-private'],['png','image/png',new Uint8Array([137,80,78,71,13,10,26,10])],
    ['jpg','image/jpeg',new Uint8Array([255,216,255])],['zip','application/zip',new Uint8Array([80,75,3,4])],
    ['docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',new Uint8Array([80,75,3,4])]];
  for(const [ext,mime,bytes] of formats) {
    const originalName=`Synthetic-Student-123456-private-name.${ext}`;
    let record=await create({file:new File([bytes],originalName,{type:mime})});
    const id=record.submission.id,originalRevision=record.submission.candidate_revision_id;
    assert.equal(record.submission.contributor,null);
    assert.ok((await admin(`/admin/api/submissions/${id}/files/${originalRevision}`)).headers.get('Content-Disposition').includes(originalName));
    async function checkPublic() {
      for(const method of ['GET','HEAD']) {
        const response=await publicDownload(id,method);assert.equal(response.status,200);
        assert.equal(response.headers.get('Content-Disposition'),`attachment; filename="resource-${id}.${ext}"`);
        assert.equal(response.headers.get('Content-Type'),mime);
        assert.match(response.headers.get('Cache-Control'),/no-store/);
        assert.equal(response.headers.get('X-Content-Type-Options'),'nosniff');
        assert.doesNotMatch(JSON.stringify([...response.headers]),/Synthetic-Student|123456-private|replacement-name|private\/v1/);
      }
    }
    record=await read(await action(record,'approve',{revision_id:originalRevision}));await checkPublic();
    record=await read(await action(record,'unpublish',{reason:'Private correction'}));
    for(const method of ['GET','HEAD']) assert.equal((await publicDownload(id,method)).status,404);
    record=await read(await replacement(record,bytes,`replacement-name-987654.${ext}`,mime));
    record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));await checkPublic();
  }
});

test('F-02 catalog generations reject mixed pages and restart to a complete, parseable live catalog',async () => {
  const {loadPublishedResources,parseCatalog}=await import('../../site/js/catalog.mjs');
  const ids=[];
  async function seed(n,date='2026-01-01T00:00:00.000Z') {
    const id=`${n.toString(16).padStart(8,'0')}-1111-4111-8111-111111111111`;
    await db.batch([
      db.prepare(`INSERT INTO submissions(id,course_id,type,title,semester,status,created_at,updated_at,last_operation)
        VALUES(?,?,'Summary','Synthetic material','','published',?,?,?)`).bind(id,course.id,date,date,id),
      db.prepare(`INSERT INTO resources(id,course_id,type,title,semester,status,published_at,updated_at,published_by)
        VALUES(?,?,'Summary','Synthetic material','','published',?,?,'synthetic')`).bind(id,course.id,date,date),
    ]);return id;
  }
  for(let n=1;n<=205;n++) ids.push(await seed(n));
  const initial=await publicCatalog();assert.equal(initial.resources.length,200);
  assert.match(initial.next_cursor,/^[A-Za-z0-9_-]+$/);assert.notEqual(initial.next_cursor,'200');
  await seed(300,'2026-11-01T00:00:00.000Z');
  const stale=await dispatch(new Request(`${publicOrigin}/resources?cursor=${initial.next_cursor}`));
  assert.equal(stale.status,409);assert.equal((await stale.json()).code,'catalog_changed');
  const originalFetch=globalThis.fetch;
  async function traversal(mutate) {
    let first=true,restarts=0;
    globalThis.fetch=async value=>{
      const response=await dispatch(new Request(value));
      if(response.status===409) restarts++;
      if(first){first=false;await mutate();}
      return response;
    };
    const resources=await loadPublishedResources(publicOrigin+'/resources');
    assert.equal(restarts,1);
    const expected=await db.prepare("SELECT id FROM resources WHERE status='published' ORDER BY published_at DESC,id").all();
    assert.deepEqual(resources.map(r=>r.id),expected.results.map(r=>r.id));
    assert.equal(new Set(resources.map(r=>r.id)).size,resources.length);
    assert.equal(parseCatalog([course],resources,{allowEmptySemester:true,downloadOrigin:publicOrigin}).resourceCount,resources.length);
  }
  try {
    await traversal(()=>seed(301,'2026-12-01T00:00:00.000Z'));
    for(const id of [ids[0],ids.at(-1)]) await traversal(()=>db.prepare("UPDATE resources SET status='unpublished' WHERE id=?").bind(id).run());
    await traversal(()=>db.prepare('DELETE FROM resources WHERE id=?').bind(ids[1]).run());
  } finally {globalThis.fetch=originalFetch;}
  // All seeded timestamps tie: an unchanged generation still terminates exactly.
  for(const cursor of ['200','bad!','a'.repeat(513),btoa(JSON.stringify([1,'0'.repeat(32),-200,'']))]) {
    assert.equal((await dispatch(new Request(`${publicOrigin}/resources?cursor=${encodeURIComponent(cursor)}`))).status,400);
  }
  const first=await publicCatalog();
  assert.equal((await dispatch(new Request(`${publicOrigin}/resources?course_id=${course.id}&cursor=${first.next_cursor}`))).status,400);
});

test('published replacement preserves old file until approval; unpublish revokes stable URLs and returns private re-review',async () => {
  let record=await create();const id=record.submission.id;
  record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  const stable=record.published.asset_url;const initialRevision=record.published.revision_id;
  record=await read(await replacement(record,'%PDF-second','second.pdf'));
  record=await read(await action(record,'metadata',{course_id:course.id,type:'Notes',title:'A corrected title',semester:'Fall 2026',contributor:null}));
  assert.equal(await (await publicDownload(id)).text(),'%PDF-original');
  assert.equal((await publicCatalog()).resources[0].title,'Synthetic academic material');
  await cleanup();assert.ok(await bucket.head((await db.prepare('SELECT object_key FROM file_revisions WHERE id=?').bind(initialRevision).first()).object_key));
  record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  assert.equal(await (await publicDownload(id)).text(),'%PDF-second');
  assert.equal((await publicCatalog()).resources[0].title,'A corrected title');
  record=await read(await action(record,'unpublish',{reason:'Correctable scan issue'}));
  assert.equal(record.submission.status,'unpublished');assert.equal(record.published.status,'unpublished');
  assert.equal(record.published.asset_url,stable);assert.equal((await publicDownload(id)).status,404);
  assert.deepEqual((await publicCatalog()).resources,[]);
  await cleanup();
  const kept=record.revisions.find(r=>r.id===record.submission.candidate_revision_id);
  assert.equal((await admin(`/admin/api/submissions/${id}/files/${kept.id}`)).status,200);
  const queue=await read(await admin('/admin/api/submissions?view=pending'));assert.equal(queue.submissions[0].id,id);
  record=await read(await action(record,'review'));
  assert.equal((await action(record,'reject',{reason:'Use permanent removal for a previously published resource'})).status,409);
  record=await read(await replacement(record,'%PDF-third','third.pdf'));
  record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  assert.equal(record.published.asset_url,stable);assert.equal(await (await publicDownload(id)).text(),'%PDF-third');
  record=await read(await action(record,'remove',{reason:'Permanent privacy removal'}));
  assert.equal(record.submission.status,'removed');assert.equal(record.submission.contributor_email,null);
  assert.equal(record.submission.contributor_sub,null);assert.equal(record.submission.title,'Removed material');
  assert.equal(record.published.revision_id,null);assert.equal((await publicDownload(id)).status,404);
  assert.deepEqual((await publicCatalog()).resources,[]);
  for(const r of record.revisions) assert.equal((await admin(`/admin/api/submissions/${id}/files/${r.id}`)).status,404);
  await cleanup();await cleanup();assert.equal((await bucket.list()).objects.length,0);
  assert.equal((await action(record,'approve',{revision_id:kept.id})).status,409);
  const history=await read(await admin('/admin/api/submissions?view=history'));assert.equal(history.submissions[0].id,id);
});

test('rejection destroys pending files, retains minimal decision, and cannot be reversed by stale approval',async () => {
  let record=await create({contributor:'Synthetic credit'});const stale=record;const id=record.submission.id;
  record=await read(await replacement(record));
  record=await read(await action(record,'reject',{reason:'Submission not suitable'}));
  assert.equal(record.submission.status,'rejected');assert.equal(record.submission.contributor,null);
  assert.equal(record.submission.contributor_email,null);assert.equal(record.submission.reason,'Submission not suitable');
  assert.equal((await action(stale,'approve',{revision_id:stale.submission.candidate_revision_id})).status,409);
  assert.equal((await publicDownload(id)).status,404);
  await cleanup();assert.equal((await bucket.list()).objects.length,0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM resources').first()).n,0);
  assert.ok(record.audit.some(a=>a.action==='submission_rejected'&&a.actor===actor));
});

test('concurrent approvals and conflicting decisions cannot duplicate or resurrect publication',async () => {
  let record=await create();const id=record.submission.id;
  const approvals=await Promise.all([action(record,'approve',{revision_id:record.submission.candidate_revision_id}),
    action(record,'approve',{revision_id:record.submission.candidate_revision_id})]);
  assert.ok(approvals.some(r=>r.status===200));
  for(const response of approvals) assert.ok([200,409].includes(response.status),await response.clone().text());
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM resources WHERE id=?').bind(id).first()).n,1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM moderation_audit WHERE submission_id=? AND action='submission_approved'").bind(id).first()).n,1);
  record=await read(await admin(`/admin/api/submissions/${id}`));
  const stale=record;
  record=await read(await action(record,'unpublish',{reason:'Scan needs correction'}));
  assert.equal((await action(stale,'approve',{revision_id:stale.submission.candidate_revision_id})).status,409);
  assert.equal((await publicDownload(id)).status,404);
  const decisions=await Promise.all([action(record,'approve',{revision_id:record.submission.candidate_revision_id}),action(record,'remove',{reason:'Permanent takedown'})]);
  assert.deepEqual(decisions.map(r=>r.status).sort(),[200,409]);
  const current=await read(await admin(`/admin/api/submissions/${id}`));
  if(current.submission.status==='removed') assert.equal((await publicDownload(id)).status,404);
  else {assert.equal(current.submission.status,'published');assert.equal((await publicDownload(id)).status,200);}
});

test('missing candidate bytes and interrupted D1 publication never produce a public resource',async () => {
  let record=await create();const id=record.submission.id;
  const file=await db.prepare('SELECT * FROM file_revisions WHERE id=?').bind(record.submission.candidate_revision_id).first();
  await bucket.delete(file.object_key);
  assert.equal((await action(record,'approve',{revision_id:file.id})).status,409);
  assert.equal((await publicDownload(id)).status,404);assert.deepEqual((await publicCatalog()).resources,[]);
  // Replace successfully, then abort inside D1's atomic batch after the guarded
  // submission UPDATE. Neither the state, audit nor resource insert may commit.
  record=await read(await replacement(record));
  const generationBefore=(await db.prepare('SELECT generation FROM catalog_state').first()).generation;
  // Abort after the resource insert and its generation trigger have executed.
  await db.prepare("CREATE TRIGGER fixture_fail_publish BEFORE INSERT ON moderation_audit WHEN NEW.action='submission_approved' BEGIN SELECT RAISE(ABORT, 'synthetic_database_failure'); END").run();
  try {
    assert.equal((await action(record,'approve',{revision_id:record.submission.candidate_revision_id})).status,503);
    const unchanged=await read(await admin(`/admin/api/submissions/${id}`));
    assert.equal(unchanged.submission.version,record.submission.version);assert.equal(unchanged.submission.status,'pending');
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM moderation_audit WHERE action='submission_approved'").first()).n,0);
    assert.equal((await db.prepare('SELECT generation FROM catalog_state').first()).generation,generationBefore);
    assert.equal((await publicDownload(id)).status,404);assert.deepEqual((await publicCatalog()).resources,[]);
  } finally {await db.prepare('DROP TRIGGER fixture_fail_publish').run();}
  record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  assert.equal(record.submission.status,'published');assert.equal((await publicDownload(id)).status,200);
});

test('withdrawal during storage access still revokes an in-flight public response',async()=>{
  let record=await create();record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  let pause,release;const paused=new Promise(resolve=>pause=resolve),continued=new Promise(resolve=>release=resolve);
  const wrapped=new Proxy(bucket,{get(target,key){
    if(key==='get')return async(...args)=>{const object=await target.get(...args);pause();await continued;return object;};
    const value=target[key];return typeof value==='function'?value.bind(target):value;
  }});
  const pending=invokeNode(new Request(`${publicOrigin}/download/${record.submission.id}`),{PRIVATE_FILES:wrapped});
  await paused;await read(await action(record,'unpublish',{reason:'Synthetic withdrawal during storage read'}));release();
  assert.equal((await pending).status,404);
});

test('replacement MIME/signature/size validation keeps current approved snapshot intact',async () => {
  let record=await create();const id=record.submission.id;
  record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  for(const args of [['invalid','invalid.pdf','application/pdf'],['%PDF-bad','bad.svg','image/svg+xml'],['%PDF-bad','bad.pdf','text/html']]) {
    assert.equal((await replacement(record,...args)).status,400);
    assert.equal(await (await publicDownload(id)).text(),'%PDF-original');
  }
  const huge=new FormData();huge.set('version',String(record.submission.version));
  huge.set('file',new File([new Uint8Array(25*1024*1024)],'large.pdf',{type:'application/pdf'}));
  // Exercise the actual bounded parser without the local HTTP bridge: an early
  // 413 while undici is still writing 25 MiB can otherwise surface as EPIPE.
  // D1/R2 remain real local bindings; external auth uses signed fixtures.
  const tooLarge=await invokeNode(new Request(`${adminOrigin}/admin/api/submissions/${id}/revisions`,{method:'POST',
    headers:{Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken()},body:huge}));
  assert.equal(tooLarge.status,413);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM file_revisions WHERE submission_id=?').bind(id).first()).n,1);
});

test('interrupted uploads are discoverable and cleanup retries are durable and idempotent',async () => {
  const record=await create();const id=record.submission.id;
  const original=await db.prepare('SELECT * FROM file_revisions WHERE submission_id=?').bind(id).first();
  await db.batch([
    db.prepare("UPDATE submissions SET status='receiving',original_revision_id=NULL,candidate_revision_id=NULL,created_at=? WHERE id=?").bind('2020-01-01T00:00:00.000Z',id),
    db.prepare("UPDATE file_revisions SET status='uploading',upload_deadline=? WHERE id=?").bind('2020-01-01T00:00:00.000Z',original.id),
  ]);
  // Call the exported cleanup function with real emulated D1 and a failing R2
  // adapter; publication/auth behavior above runs through workerd unmodified.
  const {runPrivateCleanup}=await import('../.wrangler/moderation-dist/moderation.js');
  await runPrivateCleanup({...baseBindings,DB:db,PRIVATE_FILES:{list:bucket.list.bind(bucket),delete:async()=>{throw new Error('synthetic_delete_failure');}}});
  let row=await db.prepare('SELECT * FROM file_revisions WHERE id=?').bind(original.id).first();
  assert.equal(row.status,'delete_pending');assert.equal(row.delete_attempts,1);assert.equal(row.last_delete_error,'storage_delete_failed');
  const terminal=await db.prepare('SELECT * FROM submissions WHERE id=?').bind(id).first();
  assert.equal(terminal.status,'rejected');assert.equal(terminal.contributor_email,null);
  assert.ok(await bucket.head(original.object_key));assert.equal((await publicDownload(id)).status,404);
  await db.prepare('UPDATE file_revisions SET delete_after=? WHERE id=?').bind('2020-01-01T00:00:00.000Z',row.id).run();
  await cleanup();row=await db.prepare('SELECT * FROM file_revisions WHERE id=?').bind(row.id).first();
  assert.equal(row.status,'deleted');assert.equal(row.last_delete_error,null);assert.equal(await bucket.head(original.object_key),null);
  await cleanup();assert.equal((await db.prepare('SELECT delete_attempts FROM file_revisions WHERE id=?').bind(row.id).first()).delete_attempts,2);
});


test('a late R2 PUT after terminal cleanup is reconciled and deleted again without restoring public access',async () => {
  let record=await create();const id=record.submission.id;
  const file=await db.prepare('SELECT * FROM file_revisions WHERE submission_id=?').bind(id).first();
  record=await read(await action(record,'remove',{reason:'Permanent takedown'}));
  await cleanup();assert.equal(await bucket.head(file.object_key),null);
  assert.equal((await db.prepare('SELECT status FROM file_revisions WHERE id=?').bind(file.id).first()).status,'deleted');
  // Simulate an ambiguous pre-removal PUT completing after an initial DELETE.
  await bucket.put(file.object_key,'%PDF-delayed-original');
  assert.equal((await publicDownload(id)).status,404);
  await cleanup();assert.equal(await bucket.head(file.object_key),null);
  assert.equal((await publicDownload(id)).status,404);
  assert.equal((await db.prepare('SELECT status FROM submissions WHERE id=?').bind(id).first()).status,'removed');
});

async function invokeNode(request, overrides={}, onSiteverify, ctx={waitUntil:()=>{}}) {
  const {default:worker}=await import('../.wrangler/moderation-dist/moderation.js');
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (input) => {
    const url=new URL(input instanceof Request?input.url:input);
    if(url.href===`${issuer}/cdn-cgi/access/certs` || url.href==='https://www.googleapis.com/oauth2/v3/certs') return Response.json(jwks);
    if(url.href==='https://challenges.cloudflare.com/turnstile/v0/siteverify') {onSiteverify?.();return Response.json({success:turnstileSuccess});}
    throw new Error('Unexpected Node fixture network request');
  };
  try {return await worker.fetch(request,{...baseBindings,DB:db,PRIVATE_FILES:bucket,...overrides},ctx);}
  finally {globalThis.fetch=originalFetch;}
}

test('R2 PUT and post-PUT D1 failures leave no public bytes and preserve the prior approved replacement',async () => {
  let record=await create();const id=record.submission.id;
  record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  const data=new FormData();data.set('version',String(record.submission.version));
  data.set('file',new File(['%PDF-should-not-publish'],'failed.pdf',{type:'application/pdf'}));
  const failed=await invokeNode(new Request(`${adminOrigin}/admin/api/submissions/${id}/revisions`,{method:'POST',
    headers:{Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken()},body:data}),
    {PRIVATE_FILES:new Proxy(bucket,{get(target,key){if(key==='put') return async()=>{throw new Error('synthetic_put_failure');};
      const value=target[key];return typeof value==='function'?value.bind(target):value;}})});
  assert.equal(failed.status,502,await failed.clone().text());
  const unchanged=await read(await admin(`/admin/api/submissions/${id}`));
  assert.equal(unchanged.submission.version,record.submission.version);
  assert.equal(unchanged.published.revision_id,record.published.revision_id);
  assert.equal(await (await publicDownload(id)).text(),'%PDF-original');

  let batches=0;
  const injectedDB=new Proxy(db,{get(target,key){if(key==='batch') return async statements=>{
    batches++;if(batches===2) throw new Error('synthetic_finalize_failure');return target.batch(statements);};
    const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  const submission=await invokeNode(new Request(publicOrigin+'/submit',{method:'POST',headers:{Origin:studentOrigin,
    Authorization:`Bearer ${await studentToken()}`},body:form({title:'Interrupted private upload'})}),{DB:injectedDB});
  assert.equal(submission.status,502,await submission.clone().text());
  const interrupted=await db.prepare("SELECT * FROM submissions WHERE id<>?").bind(id).first();
  assert.equal(interrupted.status,'rejected');assert.equal(interrupted.contributor_email,null);
  assert.equal((await publicDownload(interrupted.id)).status,404);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM resources WHERE id=?').bind(interrupted.id).first()).n,0);
  assert.equal((await bucket.list()).objects.length,1,'only the original approved file survives');
});

test('private submissions reject absent, false, stale or duplicate contributor acceptance before any writes',async () => {
  for (const patch of [{declaration_accepted:undefined},{declaration_accepted:'false'},
    {declaration_accepted:'on'},{declaration_version:undefined},{declaration_version:'old-version'},
    {privacy_consent_accepted:undefined},{privacy_consent_accepted:'false'},{privacy_consent_accepted:'on'},
    {privacy_consent_version:undefined},{privacy_consent_version:'old-version'},{privacy_consent_version:'1.0-2026-11-16'}]) {
    assert.equal((await submit(patch)).status,400);
  }
  for (const field of ['declaration_accepted','declaration_version','privacy_consent_accepted','privacy_consent_version']) {
    const body=form(); body.append(field,body.get(field));
    assert.equal((await dispatch(new Request(publicOrigin+'/submit',{method:'POST',
      headers:{Origin:studentOrigin,Authorization:`Bearer ${await studentToken()}`},body}))).status,400);
  }
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM submissions').first()).n,0);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM contributor_authorizations').first()).n,0);
  assert.equal((await bucket.list()).objects.length,0);
});

test('authorization binds verified identity, exact wording, file hash, original revision and event, surviving replacement/removal privately',async () => {
  let record=await create({contributor:'Chosen pseudonym'}); const id=record.submission.id;
  const receipt=await db.prepare('SELECT * FROM contributor_authorizations WHERE submission_id=?').bind(id).first();
  const event=await db.prepare("SELECT * FROM moderation_audit WHERE submission_id=? AND action='submission_received'").bind(id).first();
  assert.deepEqual(receipt,{
    submission_id:id,original_revision_id:record.submission.original_revision_id,
    received_operation_id:event.operation_id,contributor_sub:'synthetic-identity',contributor_email:studentEmail,
    declaration_version:CONTRIBUTOR_AUTHORIZATION.version,declaration_language:'en',declaration_text:CONTRIBUTOR_AUTHORIZATION.text,
    acceptance_method:'affirmative_checkbox',public_credit:'Chosen pseudonym',
    file_sha256:createHash('sha256').update('%PDF-original').digest('hex'),accepted_at:event.created_at,
    privacy_consent_version:CONTRIBUTOR_PRIVACY_CONSENT.version,privacy_consent_text:CONTRIBUTOR_PRIVACY_CONSENT.text,
  });
  assert.deepEqual(record.authorization,receipt);
  await assert.rejects(db.prepare("UPDATE contributor_authorizations SET declaration_version='changed' WHERE submission_id=?").bind(id).run(),/immutable/);
  record=await read(await replacement(record));
  record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  const catalog=JSON.stringify(await publicCatalog());
  assert.match(catalog,/Chosen pseudonym/);
  assert.ok(!catalog.includes(studentEmail) && !catalog.includes('synthetic-identity') && !catalog.includes('declaration_') && !catalog.includes('privacy_consent'));
  record=await read(await action(record,'remove',{reason:'Contributor withdrawal'}));
  assert.equal(record.submission.contributor_email,null);
  assert.deepEqual(await db.prepare('SELECT * FROM contributor_authorizations WHERE submission_id=?').bind(id).first(),receipt);
  assert.equal((await publicDownload(id)).status,404);
  assert.equal((await bucket.list()).objects.length,0);
});

test('failure to persist authorization rolls back submission receipt and ready revision atomically',async () => {
  await db.prepare("CREATE TRIGGER fixture_fail_authorization BEFORE INSERT ON contributor_authorizations BEGIN SELECT RAISE(ABORT, 'synthetic_receipt_failure'); END").run();
  try {
    assert.equal((await submit()).status,502);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM contributor_authorizations').first()).n,0);
    assert.equal((await db.prepare("SELECT COUNT(*) n FROM moderation_audit WHERE action='submission_received'").first()).n,0);
    assert.equal((await db.prepare("SELECT COUNT(*) n FROM file_revisions WHERE status='ready'").first()).n,0);
    assert.equal((await db.prepare("SELECT COUNT(*) n FROM submissions WHERE status='pending'").first()).n,0);
    assert.equal((await bucket.list()).objects.length,0);
  } finally {await db.prepare('DROP TRIGGER fixture_fail_authorization').run();}
});


test('historical and pre-privacy receipts keep their exact evidence across new consent and removal', async () => {
  const original = JSON.parse(readFileSync(new URL('./fixtures/privacy-consent-v1.json', import.meta.url), 'utf8'));
  for (const historical of [original, {version:null,text:null}]) {
    let record = await create();
    const id = record.submission.id;
    const receipt = {...record.authorization, privacy_consent_version:historical.version, privacy_consent_text:historical.text};
    // Seed a synthetic historical receipt in local D1; production records are never touched.
    await db.prepare('DELETE FROM contributor_authorizations WHERE submission_id=?').bind(id).run();
    const keys = Object.keys(receipt);
    await db.prepare(`INSERT INTO contributor_authorizations (${keys.join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).bind(...Object.values(receipt)).run();
    await create();
    assert.deepEqual((await read(await admin(`/admin/api/submissions/${id}`))).authorization, receipt);
    await assert.rejects(db.prepare('UPDATE contributor_authorizations SET privacy_consent_version=? WHERE submission_id=?').bind(CONTRIBUTOR_PRIVACY_CONSENT.version,id).run(), /immutable/);
    record = await read(await action(record,'remove',{reason:'Synthetic historical withdrawal'}));
    assert.deepEqual((await read(await admin(`/admin/api/submissions/${id}`))).authorization, receipt);
  }
});

const importForm=(patch={})=>{
  const body=new FormData();
  for(const [key,value] of Object.entries({operation_id:crypto.randomUUID(),file_sha256:createHash('sha256').update('%PDF-operator-fixture').digest('hex'),
    course_id:course.id,type:'Notes',title:'Operator fixture notes',academic_term:JSON.stringify({academic_year:'2024-2025',semester:'Fall'}),
    permission_attested:'true',attestation_version:'operator-permission-v1',file:new File(['%PDF-operator-fixture'],'operator.pdf',{type:'application/pdf'}),...patch})) {
    if(value!==undefined)body.set(key,value);
  }
  return body;
};
const importPost=body=>admin('/admin/api/import',{method:'POST',body});
async function acceptedImport(patch={}) {
  const body=importForm(patch),response=await importPost(body);
  assert.equal(response.status,201,await response.clone().text());
  return {body,receipt:await response.json()};
}
async function importNode(body,overrides={}) {
  return invokeNode(new Request(`${adminOrigin}/admin/api/import`,{method:'POST',body,
    headers:{Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken()}}),overrides);
}

test('operator import rejects anonymous/student/invalid JWT, alternate hosts and browser origin violations before writes',async()=>{
  for(const jwt of [undefined,await studentToken(),await adminToken({},wrongKey),await adminToken({exp:Math.floor(Date.now()/1000)-60}),await adminToken({email:studentEmail})]) {
    const response=await dispatch(new Request(`${adminOrigin}/admin/api/import`,{method:'POST',body:importForm(),headers:{Origin:adminOrigin,'X-Requested-With':'root-admin',...(jwt?{'Cf-Access-Jwt-Assertion':jwt}:{})}}));
    assert.ok([401,403].includes(response.status));
  }
  for(const host of [publicOrigin,'https://alternate.workers.dev']) assert.equal((await dispatch(new Request(host+'/admin/api/import',{method:'POST',body:importForm(),headers:{'Cf-Access-Jwt-Assertion':await adminToken()}}))).status,404);
  for(const headers of [{},{Origin:'https://evil.invalid','X-Requested-With':'root-admin'},{Origin:adminOrigin,'X-Requested-With':'root-admin','Sec-Fetch-Site':'cross-site'}]) {
    assert.equal((await dispatch(new Request(`${adminOrigin}/admin/api/import`,{method:'POST',body:importForm(),headers:{'Cf-Access-Jwt-Assertion':await adminToken(),...headers}}))).status,403);
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,0);assert.equal((await bucket.list()).objects.length,0);
});
test('operator input strictly validates attestation, metadata, hash, file types, bounds and repeated/private identity fields',async()=>{
  for(const patch of [{permission_attested:'false'},{permission_attested:undefined},{attestation_version:'invented'},
    {course_id:'9999999'},{type:'Past Paper'},{title:'<script>bad</script>'},{file_sha256:'a'.repeat(64)},
    {academic_term:'{"academic_year":"2024-2026","semester":"Fall"}'},{academic_term:'{"academic_year":null,"semester":"Winter"}'},
    {file:new File(['%PDF-fake'],'fake.exe',{type:'application/pdf'})},{file:new File(['bad'],'bad.pdf',{type:'application/pdf'})},
    {contributor:'Invented'},{contributor_email:actor},{declaration_accepted:'true'}]) {
    const response=await importPost(importForm(patch));assert.equal(response.status,400,await response.clone().text());
  }
  const repeated=importForm();repeated.append('course_id',course.id);assert.equal((await importPost(repeated)).status,400);
  const huge=importForm({file:new File(['%PDF-',new Uint8Array(24*1024*1024)],'huge.pdf',{type:'application/pdf'})});
  assert.equal((await importNode(huge)).status,400);
  const body=importForm();body.set('academic_term',JSON.stringify({academic_year:null,semester:null}));
  const result=await importPost(body);assert.equal(result.status,201,await result.clone().text());
  assert.equal((await db.prepare('SELECT semester FROM submissions').first()).semester,'');
});
test('valid administrator import stays private/pending with truthful provenance and no student authorization or external calls',async()=>{
  const {body,receipt}=await acceptedImport();
  const record=await read(await admin(`/admin/api/submissions/${receipt.submission_id}`));
  assert.equal(record.submission.status,'pending');assert.equal(record.submission.contributor,null);assert.equal(record.submission.contributor_sub,null);assert.equal(record.submission.contributor_email,null);
  assert.equal(record.submission.semester,'Fall 2024-2025');assert.equal(record.authorization,null);assert.equal(record.operator_import.operator_email,actor);
  assert.equal(record.operator_import.file_sha256,body.get('file_sha256'));assert.equal(record.operator_import.operation_id,body.get('operation_id'));
  assert.match(record.operator_import.attestation_text,/not claiming authorship/);assert.equal(record.audit[0].actor,actor);
  assert.equal(record.revisions[0].status,'ready');assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM resources').first()).n,0);
  assert.equal((await publicDownload(receipt.submission_id)).status,404);assert.deepEqual((await publicCatalog()).resources,[]);
  assert.ok(outbound.every(url=>url===`${issuer}/cdn-cgi/access/certs`),'imports never call Google, Turnstile, GitHub or an AI service');
  assert.equal((await read(await admin('/admin/api/submissions'))).submissions.length,1);
  // Imports work while student submissions are paused, without changing that flag.
  const different=importForm({file:new File(['%PDF-paused-fixture'],'paused.pdf',{type:'application/pdf'}),file_sha256:createHash('sha256').update('%PDF-paused-fixture').digest('hex')});
  assert.equal((await importNode(different,{SUBMISSIONS_ENABLED:'false',TURNSTILE_SECRET:''})).status,201);
});
test('durable same-operation receipts survive response loss, moderation changes and removal; duplicate content never reserves another submission',async()=>{
  const {body,receipt}=await acceptedImport();
  assert.deepEqual(await read(await importPost(body)),receipt);
  const changed=importForm(Object.fromEntries(body));changed.set('title','Changed payload');
  const conflict=await importPost(changed);assert.equal(conflict.status,409);assert.equal((await conflict.json()).code,'operation_conflict');
  const duplicate=await importPost(importForm());assert.equal(duplicate.status,409);assert.equal((await duplicate.json()).code,'duplicate_content');
  const preflight=await admin(`/admin/api/import/${crypto.randomUUID()}?file_sha256=${body.get('file_sha256')}`);assert.equal(preflight.status,409);
  let record=await read(await admin(`/admin/api/submissions/${receipt.submission_id}`));
  record=await read(await action(record,'remove',{reason:'Synthetic removal'}));assert.equal(record.submission.status,'removed');
  const replay=await read(await importPost(body));assert.equal(replay.submission_id,receipt.submission_id);assert.equal(replay.moderation_status,'removed');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,1);assert.equal((await bucket.list()).objects.length,0);
  assert.equal((await importPost(importForm())).status,409);
  const lookup=await read(await admin(`/admin/api/import/${body.get('operation_id')}`));assert.equal(lookup.accepted_at,receipt.accepted_at);
});
test('concurrent same-operation and same-content imports reserve one submission and one ready revision',async()=>{
  const body=importForm();
  const results=await Promise.all([importPost(body),importPost(body),importPost(importForm())]);
  assert.equal(results.filter(r=>r.status===201).length,1);
  assert.ok(results.every(r=>[200,201,409].includes(r.status)));
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM file_revisions WHERE status='ready'").first()).n,1);
  assert.equal((await bucket.list()).objects.length,1);
});
test('operator imports use all existing moderation actions and enforce no public credit at metadata and D1 boundaries',async()=>{
  const {receipt}=await acceptedImport();let record=await read(await admin(`/admin/api/submissions/${receipt.submission_id}`));
  assert.equal((await action(record,'metadata',{...record.submission,contributor:'Operator'})).status,400);
  await assert.rejects(db.prepare('UPDATE submissions SET contributor=? WHERE id=?').bind('Operator',receipt.submission_id).run(),/credit|identity/);
  record=await read(await action(record,'review'));
  record=await read(await action(record,'metadata',{...record.submission,title:'Reviewed fixture',contributor:null}));
  record=await read(await replacement(record,'%PDF-cleaned-operator'));
  record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  assert.equal(record.published.contributor,null);assert.equal(await (await publicDownload(receipt.submission_id)).text(),'%PDF-cleaned-operator');
  record=await read(await action(record,'unpublish',{reason:'Synthetic review'}));assert.equal((await publicDownload(receipt.submission_id)).status,404);
  record=await read(await action(record,'review'));record=await read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
  record=await read(await action(record,'remove',{reason:'Synthetic cleanup'}));await cleanup();assert.equal((await bucket.list()).objects.length,0);
  assert.equal(record.authorization,null);assert.equal(record.operator_import.operation_id,receipt.operation_id);
});
test('known student original content is flagged as duplicate without changing genuine contributor evidence',async()=>{
  const student=await create();const authorization=student.authorization;
  const response=await importPost(importForm({file:new File(['%PDF-original'],'student.pdf',{type:'application/pdf'}),file_sha256:createHash('sha256').update('%PDF-original').digest('hex')}));
  assert.equal(response.status,409);assert.equal((await response.json()).code,'duplicate_content');
  assert.deepEqual((await read(await admin(`/admin/api/submissions/${student.submission.id}`))).authorization,authorization);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM operator_imports').first()).n,0);
});
test('failed R2 imports clean up durably and retry the same operation/submission with a fresh immutable revision',async()=>{
  const body=importForm();const failing=new Proxy(bucket,{get(target,key){if(key==='put')return async()=>{throw new Error('synthetic_put_failure');};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  const response=await importNode(body,{PRIVATE_FILES:failing});assert.equal(response.status,502,await response.clone().text());
  const before=await db.prepare('SELECT * FROM operator_imports').first();assert.equal(before.accepted_at,null);
  assert.equal((await db.prepare('SELECT status FROM file_revisions').first()).status,'deleted');
  const retry=await importPost(body);assert.equal(retry.status,201,await retry.clone().text());const receipt=await retry.json();assert.equal(receipt.submission_id,before.submission_id);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM file_revisions').first()).n,2);
});
test('post-PUT D1 rollback, cleanup failure and committed-but-unacknowledged finalize are safe to retry',async()=>{
  const body=importForm();
  await db.prepare("CREATE TRIGGER fixture_fail_import BEFORE UPDATE OF accepted_at ON operator_imports WHEN NEW.accepted_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'synthetic_receipt_failure'); END").run();
  try {
    const failed=await importNode(body);assert.equal(failed.status,502,await failed.clone().text());
    assert.equal((await db.prepare('SELECT accepted_at FROM operator_imports').first()).accepted_at,null);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM moderation_audit').first()).n,0);
    assert.equal((await bucket.list()).objects.length,0);
  } finally {await db.prepare('DROP TRIGGER fixture_fail_import').run();}
  let committed=false;
  const ambiguousDB=new Proxy(db,{get(target,key){if(key==='batch')return async statements=>{
    const result=await target.batch(statements);
    if(!committed && (await db.prepare('SELECT accepted_at FROM operator_imports').first())?.accepted_at){committed=true;throw new Error('lost commit acknowledgement');}
    return result;
  };const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  const retried=await importNode(body,{DB:ambiguousDB});assert.equal(retried.status,200,await retried.clone().text());
  const receipt=await retried.json();assert.ok(receipt.accepted_at);assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM file_revisions WHERE status='ready'").first()).n,1);
});
test('unconfirmed in-flight import blocks replay until deadline cleanup and never revives a late prior revision',async()=>{
  const body=importForm();let release,started;
  const waitStarted=new Promise(resolve=>{started=resolve;});const waitRelease=new Promise(resolve=>{release=resolve;});
  const delayed=new Proxy(bucket,{get(target,key){if(key==='put')return async(...args)=>{started();await waitRelease;return target.put(...args);};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  const first=importNode(body,{PRIVATE_FILES:delayed});await waitStarted;
  const blocked=await importPost(body);assert.equal(blocked.status,409);assert.equal((await blocked.json()).code,'import_in_progress');
  await db.prepare("UPDATE submissions SET created_at='2020-01-01T00:00:00.000Z'").run();
  await db.prepare("UPDATE file_revisions SET upload_deadline='2020-01-01T00:00:00.000Z'").run();await cleanup();
  const retried=await importPost(body);assert.equal(retried.status,201,await retried.clone().text());
  release();const late=await first;assert.ok([200,502].includes(late.status));await cleanup();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM file_revisions WHERE status='ready'").first()).n,1);
  assert.equal((await bucket.list()).objects.length,1);assert.equal((await publicCatalog()).resources.length,0);
});

test('initial D1 reservation failure never writes R2; failed deletion blocks retry until cleanup succeeds',async()=>{
  const body=importForm();
  const failIntent=new Proxy(db,{get(target,key){if(key==='batch')return async()=>{throw new Error('synthetic_intent_failure');};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  assert.equal((await importNode(body,{DB:failIntent})).status,503);
  assert.equal((await bucket.list()).objects.length,0);assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,0);
  const failStorage=new Proxy(bucket,{get(target,key){if(['put','delete'].includes(key))return async()=>{throw new Error('synthetic_storage_failure');};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  assert.equal((await importNode(body,{PRIVATE_FILES:failStorage})).status,502);
  const revision=await db.prepare('SELECT * FROM file_revisions').first();assert.equal(revision.status,'delete_pending');assert.equal(revision.last_delete_error,'storage_delete_failed');
  const blocked=await importPost(body);assert.equal(blocked.status,409);assert.equal((await blocked.json()).code,'cleanup_pending');
  await db.prepare("UPDATE file_revisions SET delete_after='2020-01-01T00:00:00.000Z'").run();await cleanup();
  const response=await importPost(body);assert.equal(response.status,201,await response.clone().text());
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,1);
});

test('fresh operator retry retains its new upload window even when the original reservation is old',async()=>{
  const body=importForm();
  const failStorage=new Proxy(bucket,{get(target,key){if(key==='put')return async()=>{throw new Error('synthetic_failure');};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  assert.equal((await importNode(body,{PRIVATE_FILES:failStorage})).status,502);
  await db.prepare("UPDATE submissions SET created_at='2020-01-01T00:00:00.000Z'").run();
  let release,started;const waitStarted=new Promise(resolve=>{started=resolve;});const waitRelease=new Promise(resolve=>{release=resolve;});
  const delayed=new Proxy(bucket,{get(target,key){if(key==='put')return async(...args)=>{started();await waitRelease;return target.put(...args);};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
  const retry=importNode(body,{PRIVATE_FILES:delayed});await waitStarted;
  try {await cleanup();assert.equal((await db.prepare('SELECT status FROM submissions').first()).status,'receiving');}finally{release();}
  const response=await retry;assert.equal(response.status,201,await response.clone().text());
});

test('local CLI and protected Worker cooperate through synthetic Access forwarding and recover a lost POST response',async()=>{
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const {scanDirectory}=await import('../../scripts/bulk-import-manifest.mjs');const {uploadManifest}=await import('../../scripts/bulk-import.mjs');
  const directory=await mkdtemp(join(tmpdir(),'operator-worker-integration-'));
  try {
    await writeFile(join(directory,'synthetic.pdf'),'%PDF-cli-worker-integration');
    const manifest=await scanDirectory(directory),entry=manifest.entries[0];
    Object.assign(entry,{course_id:course.id,title:'CLI integration fixture',type:'Notes',review_status:'ready',permission_attested:true});
    let posts=0;
    const fetcher=async(url,options)=>{
      assert.equal(options.headers['Cf-Access-Token'],'synthetic-application-token');
      // Emulate only Access's validated-token-to-assertion forwarding. No network
      // reaches Access or production; the Worker still verifies the signed JWT.
      const headers=new Headers(options.headers);headers.set('Cf-Access-Jwt-Assertion',await adminToken());
      const response=await dispatch(new Request(url,{...options,headers}));
      if(options.method==='POST'){posts++;assert.equal(response.status,201,await response.clone().text());throw new Error('synthetic lost response');}
      return response;
    };
    const options={origin:adminOrigin,token:'synthetic-application-token',execute:true,attest:true,fetcher};
    await uploadManifest(manifest,options);assert.equal(entry.import_status,'unknown');
    await uploadManifest(manifest,options);assert.equal(entry.import_status,'imported');assert.equal(posts,1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM submissions').first()).n,1);
    assert.equal((await publicDownload(entry.receipt.submission_id)).status,404);
  } finally {await rm(directory,{recursive:true,force:true});}
});

const readAnalytics = async () => read(await admin('/admin/api/analytics'));
const downloadCount = async id => (await db.prepare('SELECT download_count FROM resources WHERE id=?').bind(id).first()).download_count;
const catalogGeneration = async () => (await db.prepare('SELECT generation FROM catalog_state WHERE singleton=1').first()).generation;
const approveResource = async record => read(await action(record,'approve',{revision_id:record.submission.candidate_revision_id}));
async function expectDownloadCount(id, expected) {
  const deadline = Date.now()+3000;
  while (Date.now() < deadline) {
    if (await downloadCount(id) === expected) return;
    await new Promise(resolve => setTimeout(resolve,15));
  }
  assert.equal(await downloadCount(id),expected);
}

test('public GET counts once per response, including concurrent direct links, without changing catalog or publication metadata',async()=>{
  const record=await approveResource(await create());
  const id=record.submission.id;
  const generation=await catalogGeneration();
  const before=await db.prepare('SELECT published_at,updated_at FROM resources WHERE id=?').bind(id).first();
  assert.equal(await downloadCount(id),0);

  const response=await publicDownload(id);
  assert.equal(response.status,200);
  assert.equal(await response.text(),'%PDF-original');
  await expectDownloadCount(id,1);

  const downloads=await Promise.all(Array.from({length:12},()=>publicDownload(id)));
  await Promise.all(downloads.map(async result=>{
    assert.equal(result.status,200);
    assert.equal(await result.text(),'%PDF-original');
  }));
  await expectDownloadCount(id,13);
  assert.equal(await catalogGeneration(),generation);
  assert.deepEqual(await db.prepare('SELECT published_at,updated_at FROM resources WHERE id=?').bind(id).first(),before);
  assert.ok(!Object.hasOwn((await publicCatalog()).resources[0],'download_count'));
});

test('HEAD, prefetch, administrative previews, missing files, bad integrity and unavailable resources do not schedule increments',async()=>{
  let record=await approveResource(await create());
  const id=record.submission.id, revision=record.submission.candidate_revision_id;
  const waits=[];
  const inspect=(target=id,method='GET',headers={})=>invokeNode(new Request(publicOrigin+'/download/'+target,{method,headers}),{},undefined,{
    waitUntil:task=>waits.push(task),
  });
  assert.equal((await inspect(id,'HEAD')).status,200);
  for(const headers of [{'Sec-Purpose':'prefetch'},{'Sec-Purpose':'prefetch;prerender'},{'Purpose':'prefetch'},{'X-Moz':'prefetch'}]) {
    const res=await inspect(id,'GET',headers);
    assert.equal(res.status,200);
    assert.equal(await res.text(),'%PDF-original');
  }
  const preview=await admin(`/admin/api/submissions/${id}/files/${revision}`);
  assert.equal(preview.status,200);
  await preview.arrayBuffer();
  assert.equal((await inspect(crypto.randomUUID())).status,404);

  const revisionRow=await db.prepare('SELECT object_key FROM file_revisions WHERE id=?').bind(revision).first();
  await bucket.put(revisionRow.object_key,'%PDF-wrong-size-and-etag');
  assert.equal((await inspect()).status,404);
  await bucket.delete(revisionRow.object_key);
  assert.equal((await inspect()).status,404);
  record=await read(await action(record,'unpublish',{reason:'Fixture withdrawal'}));
  assert.equal((await inspect()).status,404);
  assert.equal(waits.length,0);
  assert.equal(await downloadCount(id),0);
});

test('analytics write failure leaves the successful public download response available',async()=>{
  const record=await approveResource(await create());
  const id=record.submission.id;
  await db.prepare("CREATE TRIGGER test_download_failure BEFORE UPDATE OF download_count ON resources BEGIN SELECT RAISE(ABORT, 'synthetic analytics failure'); END").run();
  try {
    const waits=[];
    const response=await invokeNode(new Request(publicOrigin+'/download/'+id),{},undefined,{waitUntil:task=>waits.push(task)});
    assert.equal(response.status,200);
    assert.equal(await response.text(),'%PDF-original');
    assert.equal(waits.length,1);
    await Promise.all(waits);
    assert.equal(await downloadCount(id),0);
  } finally {await db.prepare('DROP TRIGGER test_download_failure').run();}
});

test('counts survive edits, replacement, unpublication, republication and permanent removal',async()=>{
  let record=await approveResource(await create());
  const id=record.submission.id;
  assert.equal((await (await publicDownload(id)).text()),'%PDF-original');
  await expectDownloadCount(id,1);
  record=await read(await action(record,'metadata',{...record.submission,title:'Updated counting fixture'}));
  assert.equal(await downloadCount(id),1);
  record=await read(await replacement(record,'%PDF-replacement'));
  record=await approveResource(record);
  assert.equal(await downloadCount(id),1);
  assert.equal((await (await publicDownload(id)).text()),'%PDF-replacement');
  await expectDownloadCount(id,2);
  record=await read(await action(record,'unpublish',{reason:'Fixture re-review'}));
  assert.equal(await downloadCount(id),2);
  assert.equal((await publicDownload(id)).status,404);
  record=await approveResource(record);
  assert.equal(await downloadCount(id),2);
  record=await read(await action(record,'remove',{reason:'Fixture cleanup'}));
  assert.equal(record.published.title,'Removed material');
  assert.equal(await downloadCount(id),2);
  assert.equal((await publicDownload(id)).status,404);
});

test('protected analytics reports historical and current aggregates, zero state and deterministic top results',async()=>{
  const empty=await readAnalytics();
  assert.equal(empty.counter_baseline_at,'2026-11-25T09:15:00.000Z');
  assert.deepEqual(empty.overview,{total_downloads:0,total_guide_views:0,total_quiz_views:0,published_resources:0,published_study_guides:0,published_quizzes:0,downloaded_published_resources:0,top_course:null,top_resource:null});
  assert.deepEqual(empty.resources,[]);
  const published=await approveResource(await create({title:'Published fixture'}));
  const withdrawn=await approveResource(await create({title:'Withdrawn fixture'}));
  const zero=await approveResource(await create({title:'Zero fixture',course_id:otherCourse.id}));
  await Promise.all([[published,3],[withdrawn,5]].map(async ([record,count])=>{
    const id=record.submission.id;
    for(let i=0;i<count;i++) assert.equal(await (await publicDownload(id)).text(),'%PDF-original');
    await expectDownloadCount(id,count);
  }));
  await read(await action(withdrawn,'unpublish',{reason:'Fixture withdrawal'}));
  const response=await admin('/admin/api/analytics');
  assert.match(response.headers.get('Cache-Control'),/no-store/);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'),null);
  const result=await read(response);
  assert.equal(result.overview.total_downloads,8);
  assert.equal(result.overview.total_guide_views,0);
  assert.equal(result.overview.total_quiz_views,0);
  assert.equal(result.overview.published_resources,2);
  assert.equal(result.overview.published_study_guides,0);
  assert.equal(result.overview.published_quizzes,0);
  assert.equal(result.overview.downloaded_published_resources,1);
  assert.equal(result.overview.top_course.course_id,course.id);
  assert.equal(result.overview.top_resource.id,withdrawn.submission.id);
  assert.deepEqual(result.resources.map(row=>[row.id,row.download_count,row.status]),[
    [withdrawn.submission.id,5,'unpublished'],[published.submission.id,3,'published'],[zero.submission.id,0,'published'],
  ]);
  assert.deepEqual(result.courses,[
    {course_id:course.id,download_count:8,published_download_count:3,guide_view_count:0,quiz_view_count:0},
    {course_id:otherCourse.id,download_count:0,published_download_count:0,guide_view_count:0,quiz_view_count:0},
  ]);
  for(const jwt of [await studentToken(),await adminToken({email:studentEmail}),await adminToken({},wrongKey)]) {
    assert.ok([401,403].includes((await admin('/admin/api/analytics',{jwt})).status));
  }
});

const guideScript = 'console.log("study-guide-ok");';
const validGuideHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><style>@font-face{font-family:Barlow;src:url('/assets/fonts/barlow-semi-condensed-latin-700-normal.woff2') format('woff2');}</style></head>
<body>
  <header>
    <a data-guide-home href="#top">root/archive</a>
    <a data-guide-course href="#course">Course</a>
    <a data-guide-about href="#about">About</a>
    <a data-export-pdf href="#print">Export PDF</a>
  </header>
  <main><svg viewBox="0 0 100 40"><marker id="arr-slate"></marker><path marker-end="url(#arr-slate)"/></svg></main>
  <script>${guideScript}</script>
</body>
</html>`;
const validGuidePdf = '%PDF-1.7\n%study-guide-v1';

function guideForm(patch={}) {
  const data=new FormData();
  const htmlBody=patch.htmlBody ?? validGuideHtml;
  const pdfBody=patch.pdfBody ?? validGuidePdf;
  for (const [k,v] of Object.entries({
    course_id:course.id, slug:'data-security-midterm', title:'Midterm Study Guide',
    scope:'Weeks 1–6', semester:'', version:'v1',
    html:new File([htmlBody],'guide.html',{type:'text/html'}),
    pdf:new File([pdfBody],'guide.pdf',{type:'application/pdf'}),
  })) {
    data.set(k, patch[k] ?? v);
  }
  for (const extra of ['create_only', 'record_version']) {
    if (patch[extra] !== undefined) data.set(extra, String(patch[extra]));
  }
  return data;
}

test('study guides validate strict HTML/PDF constraints, require admin auth, rewrite hosted links, enforce CSP, count views/downloads excluding prefetch, and clean up R2 cleanly', async () => {
  // Student portal strictly rejects Study Guide type and HTML uploads.
  assert.equal((await submit({type:'Study Guide'})).status,400);
  assert.equal((await submit({file:new File([validGuideHtml],'guide.html',{type:'text/html'})})).status,400);

  // Anonymous/student/wrong-origin access to admin study guide endpoints fails.
  assert.equal((await dispatch(new Request(`${adminOrigin}/admin/api/study-guides`,{method:'POST',body:guideForm(),headers:{Origin:adminOrigin,'X-Requested-With':'root-admin'}}))).status,401);
  for (const jwt of ['', await studentToken(), await adminToken({email:studentEmail})]) {
    assert.ok([401,403].includes((await admin('/admin/api/study-guides',{method:'POST',body:guideForm(),jwt})).status));
  }
  assert.equal((await dispatch(new Request(publicOrigin+'/admin/api/study-guides'))).status,404);

  // Reject XSS vectors, external resources, multiple scripts, bad slug/PDF before D1/R2 writes.
  for (const badHtml of [
    '<!doctype html><button onclick="alert(1)">x</button>',
    '<!doctype html><img src="https://attacker.invalid/p.png">',
    '<!doctype html><iframe src="/"></iframe>',
    '<!doctype html><script>1</script><script>2</script>',
    '<!doctype html><style>@import "https://evil.invalid/x.css";</style>',
    '<!doctype html><base href="https://evil.invalid/">',
  ]) {
    const bad=await admin('/admin/api/study-guides',{method:'POST',body:guideForm({html:new File([badHtml],'bad.html',{type:'text/html'})})});
    assert.equal(bad.status,400);
  }
  assert.equal((await admin('/admin/api/study-guides',{method:'POST',body:guideForm({slug:'Bad_Slug'})})).status,400);
  assert.equal((await admin('/admin/api/study-guides',{method:'POST',body:guideForm({pdf:new File(['notpdf'],'bad.pdf',{type:'application/pdf'})})})).status,400);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM study_guides').first()).n,0);
  assert.equal((await bucket.list()).objects.length,0);

  // Upload draft v1 via admin API: private until published.
  const uploadRes=await admin('/admin/api/study-guides',{method:'POST',body:guideForm()});
  assert.equal(uploadRes.status,201,await uploadRes.clone().text());
  const draft=await uploadRes.json();
  const id=draft.guide.id, rev1=draft.guide.current_revision_id;
  assert.equal(draft.guide.status,'draft');
  assert.equal(draft.revisions[0].status,'ready');
  assert.equal(draft.revisions[0].script_sha256,createHash('sha256').update(guideScript).digest('base64'));
  assert.equal((await bucket.list()).objects.length,2);
  assert.equal((await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`))).status,404);
  assert.equal((await publicDownload(id)).status,404);
  assert.deepEqual((await publicCatalog()).resources,[]);

  // Admin file downloads must use attachment + FILE_CSP (never inline HTML on admin origin).
  const adminHtml=await admin(`/admin/api/study-guides/${id}/files/${rev1}?artifact=html`);
  assert.equal(adminHtml.status,200);
  assert.match(adminHtml.headers.get('Content-Disposition'),/^attachment;/);
  assert.match(adminHtml.headers.get('Content-Security-Policy'),/sandbox/);
  await adminHtml.text();

  // Publish v1 and verify HTMLRewriter + strict CSP + public catalog + PDF download + analytics.
  const pubRes=await admin(`/admin/api/study-guides/${id}/publish`,{
    method:'POST', body:{record_version:draft.guide.record_version, revision_id:rev1},
  });
  const published=await read(pubRes);
  assert.equal(published.guide.status,'published');
  assert.equal(published.public_guide_url,`${studentOrigin}/guides/data-security-midterm`);
  assert.equal(published.public_pdf_url,`${publicOrigin}/download/${id}`);

  // Trailing slash redirects cleanly without counting a view.
  const redir=await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm/`,{redirect:'manual'}));
  assert.equal(redir.status,308);
  assert.equal(redir.headers.get('Location'),`${studentOrigin}/guides/data-security-midterm`);

  // GET /guides/:slug via Miniflare workerd exercises real HTMLRewriter & CSP headers.
  const viewRes=await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`));
  assert.equal(viewRes.status,200);
  assert.match(viewRes.headers.get('Content-Type'),/^text\/html/);
  assert.match(viewRes.headers.get('Cache-Control'),/no-store/);
  assert.equal(viewRes.headers.get('Cross-Origin-Opener-Policy'),'same-origin');
  const expectedHash=createHash('sha256').update(guideScript).digest('base64');
  assert.equal(
    viewRes.headers.get('Content-Security-Policy'),
    `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'sha256-${expectedHash}'; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`
  );
  const renderedHtml=await viewRes.text();
  assert.match(renderedHtml,new RegExp(`href="${publicOrigin}/download/${id}"`));
  assert.match(renderedHtml,/data-hosted-pdf="1"/);
  assert.match(renderedHtml,/data-guide-home[^>]*href="\/"/);
  assert.match(renderedHtml,new RegExp(`data-guide-course[^>]*href="/\\?course=${course.id}"`));
  assert.match(renderedHtml,/data-guide-about[^>]*href="\/\?view=about"/);

  // HEAD and prefetch/prerender must NOT increment view_count.
  assert.equal((await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`,{method:'HEAD'}))).status,200);
  for(const headers of [{'Sec-Purpose':'prefetch'},{'Sec-Purpose':'prerender'},{'Purpose':'prefetch'},{'X-Moz':'prefetch'}]) {
    const r=await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`,{headers}));
    assert.equal(r.status,200);
    await r.text();
  }

  const deadline=Date.now()+3000;
  while(Date.now()<deadline && (await db.prepare('SELECT view_count FROM study_guides WHERE id=?').bind(id).first()).view_count!==1) {
    await new Promise(r=>setTimeout(r,15));
  }
  assert.equal((await db.prepare('SELECT view_count FROM study_guides WHERE id=?').bind(id).first()).view_count,1);

  // Catalog includes Study Guide without exposing private counters.
  const cat=await publicCatalog();
  assert.equal(cat.resources.length,1);
  assert.deepEqual(cat.resources[0],{
    id, course_id:course.id, type:'Study Guide', title:'Midterm Study Guide', semester:'',
    contributor:null, created_at:published.guide.published_at,
    asset_url:`${publicOrigin}/download/${id}`, guide_url:`${studentOrigin}/guides/data-security-midterm`,
    scope:'Weeks 1–6', version:'v1',
  });
  assert.ok(!Object.hasOwn(cat.resources[0],'view_count'));
  assert.ok(!Object.hasOwn(cat.resources[0],'download_count'));

  // Public PDF download serves exact PDF with guide filename and counts once.
  const pdfHead=await publicDownload(id,'HEAD');
  assert.equal(pdfHead.status,200);
  assert.equal(pdfHead.headers.get('Content-Disposition'),'attachment; filename="guide-data-security-midterm-v1.pdf"');
  const pdfGet=await publicDownload(id,'GET');
  assert.equal(pdfGet.status,200);
  assert.equal(await pdfGet.text(),validGuidePdf);
  const dlDeadline=Date.now()+3000;
  while(Date.now()<dlDeadline && (await db.prepare('SELECT download_count FROM study_guides WHERE id=?').bind(id).first()).download_count!==1) {
    await new Promise(r=>setTimeout(r,15));
  }
  assert.equal((await db.prepare('SELECT download_count FROM study_guides WHERE id=?').bind(id).first()).download_count,1);

  // Analytics unifies study guide views + PDF downloads.
  const stats=await readAnalytics();
  assert.equal(stats.overview.total_guide_views,1);
  assert.equal(stats.overview.total_downloads,1);
  assert.equal(stats.overview.published_resources,1);
  assert.equal(stats.overview.published_study_guides,1);
  assert.deepEqual(stats.courses,[{course_id:course.id,download_count:1,published_download_count:1,guide_view_count:1,quiz_view_count:0}]);
  assert.equal(stats.resources[0].type,'Study Guide');
  assert.equal(stats.resources[0].view_count,1);
  assert.equal(stats.resources[0].download_count,1);

  // Upload v2 draft while v1 remains published (v1 PDF & live version label remain intact).
  const v2Upload=await admin('/admin/api/study-guides',{
    method:'POST',
    body:guideForm({version:'v2', pdf:new File(['%PDF-1.7\n%study-guide-v2'],'guide-v2.pdf',{type:'application/pdf'})}),
  });
  assert.equal(v2Upload.status,201);
  const v2Draft=await v2Upload.json();
  const rev2=v2Draft.guide.current_revision_id;
  assert.equal(v2Draft.guide.version,'v1');
  assert.equal(await (await publicDownload(id)).text(),validGuidePdf);

  // Publish v2 -> superseded v1 is deleted cleanly; PDF download serves v2 with guide-...-v2.pdf filename.
  const v2Pub=await read(await admin(`/admin/api/study-guides/${id}/publish`,{
    method:'POST', body:{record_version:v2Draft.guide.record_version, revision_id:rev2},
  }));
  assert.equal(v2Pub.guide.version,'v2');
  assert.equal((await bucket.list()).objects.length,2);
  const pdfGetV2=await publicDownload(id,'GET');
  assert.equal(pdfGetV2.headers.get('Content-Disposition'),'attachment; filename="guide-data-security-midterm-v2.pdf"');
  assert.equal(await pdfGetV2.text(),'%PDF-1.7\n%study-guide-v2');

  // Unpublish retains R2 objects privately while revoking public routes.
  const unpub=await read(await admin(`/admin/api/study-guides/${id}/unpublish`,{
    method:'POST', body:{record_version:v2Pub.guide.record_version, reason:'Editorial review'},
  }));
  assert.equal((await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`))).status,404);
  assert.equal((await publicDownload(id)).status,404);
  assert.deepEqual((await publicCatalog()).resources,[]);
  assert.equal((await bucket.list()).objects.length,2);

  // Re-publish keeps accumulated counters, then permanent removal deletes all R2 objects cleanly.
  const repub=await read(await admin(`/admin/api/study-guides/${id}/publish`,{
    method:'POST', body:{record_version:unpub.guide.record_version, revision_id:rev2},
  }));
  assert.equal((await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`))).status,200);
  const removed=await read(await admin(`/admin/api/study-guides/${id}/remove`,{
    method:'POST', body:{record_version:repub.guide.record_version, reason:'Archived'},
  }));
  assert.equal(removed.guide.status,'removed');
  assert.equal(removed.guide.title,'Removed material');
  assert.equal((await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`))).status,404);
  assert.equal((await publicDownload(id)).status,404);
  assert.equal((await bucket.list()).objects.length,0);
  assert.equal(removed.audit[0].action,'guide_removed');
});

test('study guide metadata and revision endpoints enforce auth, origin/CSRF, and actual body/file size limits', async () => {
  const uploadRes=await admin('/admin/api/study-guides',{method:'POST',body:guideForm()});
  assert.equal(uploadRes.status,201);
  const created=await uploadRes.json();
  const id=created.guide.id;
  const metaBody={record_version:created.guide.record_version,course_id:course.id,title:'Updated Title',scope:'Weeks 1–8',semester:'Fall 2026'};

  // Reject anonymous, student, non-admin, wrong-origin, missing CSRF, cross-site, and publicOrigin requests.
  for (const endpoint of [`/admin/api/study-guides/${id}/metadata`, `/admin/api/study-guides/${id}/revisions`]) {
    const isJson=endpoint.endsWith('/metadata');
    const makeInit=()=>isJson
      ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(metaBody)}
      : {method:'POST',body:(()=>{const f=new FormData();f.set('record_version',String(created.guide.record_version));f.set('version','v2');f.set('html',new File([validGuideHtml],'guide.html',{type:'text/html'}));return f;})()};
    // Missing JWT -> 401
    assert.equal((await dispatch(new Request(`${adminOrigin}${endpoint}`,{...makeInit(),headers:{...(isJson?{'Content-Type':'application/json'}:{}),Origin:adminOrigin,'X-Requested-With':'root-admin'}}))).status,401);
    // Student / non-admin JWT -> 401/403
    for (const jwt of ['', await studentToken(), await adminToken({email:studentEmail}), await adminToken({}, wrongKey)]) {
      assert.ok([401,403].includes((await admin(endpoint,{method:'POST',body:isJson?metaBody:makeInit().body,jwt})).status));
    }
    // Wrong Origin -> 403
    assert.equal((await dispatch(new Request(`${adminOrigin}${endpoint}`,{...makeInit(),headers:{...(isJson?{'Content-Type':'application/json'}:{}),'Cf-Access-Jwt-Assertion':await adminToken(),Origin:'https://evil.invalid','X-Requested-With':'root-admin'}}))).status,403);
    // Missing X-Requested-With -> 403
    assert.equal((await dispatch(new Request(`${adminOrigin}${endpoint}`,{...makeInit(),headers:{...(isJson?{'Content-Type':'application/json'}:{}),'Cf-Access-Jwt-Assertion':await adminToken(),Origin:adminOrigin}}))).status,403);
    // Cross-site Sec-Fetch-Site -> 403
    assert.equal((await invokeNode(new Request(`${adminOrigin}${endpoint}`,{...makeInit(),headers:{...(isJson?{'Content-Type':'application/json'}:{}),'Cf-Access-Jwt-Assertion':await adminToken(),Origin:adminOrigin,'X-Requested-With':'root-admin','Sec-Fetch-Site':'cross-site'}}))).status,403);
    // Wrong host (publicOrigin) -> 404
    assert.equal((await dispatch(new Request(`${publicOrigin}${endpoint}`,{...makeInit(),headers:{...(isJson?{'Content-Type':'application/json'}:{}),'Cf-Access-Jwt-Assertion':await adminToken(),Origin:adminOrigin,'X-Requested-With':'root-admin'}}))).status,404);
  }

  // Oversized JSON (> 8 KiB) rejected with 413 when Content-Length is omitted OR spoofed small.
  const bigJsonBytes=new TextEncoder().encode(JSON.stringify({...metaBody,scope:'x'.repeat(9000)}));
  for (const extraHeaders of [{}, {'Content-Length':'100'}]) {
    const stream=new ReadableStream({start(c){c.enqueue(bigJsonBytes);c.close();}});
    const res=await invokeNode(new Request(`${adminOrigin}/admin/api/study-guides/${id}/metadata`,{
      method:'POST',
      headers:{'Content-Type':'application/json',Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken(),...extraHeaders},
      body:stream, duplex:'half',
    }));
    assert.equal(res.status,413);
  }

  // Oversized multipart (> 27 MiB) rejected with 413 when Content-Length is omitted OR spoofed small.
  const oversizeStream=async(extraHeaders)=>invokeNode(new Request(`${adminOrigin}/admin/api/study-guides/${id}/revisions`,{
    method:'POST',
    headers:{'Content-Type':'multipart/form-data; boundary=----rootbound',Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken(),...extraHeaders},
    body:new ReadableStream({
      start(c){
        const chunk=new Uint8Array(1024*1024);
        for(let i=0;i<28;i++) c.enqueue(chunk);
        c.close();
      },
    }),
    duplex:'half',
  }));
  assert.equal((await oversizeStream({})).status,413);
  assert.equal((await oversizeStream({'Content-Length':'256'})).status,413);

  // Oversized individual HTML (> 2 MiB) and oversized individual PDF (> 24 MiB, total < 27 MiB) -> 413 with zero extra revisions/R2 objects.
  const bigHtmlForm=new FormData();
  bigHtmlForm.set('record_version',String(created.guide.record_version));
  bigHtmlForm.set('version','v2');
  bigHtmlForm.set('html',new File([`<!doctype html><p>${'a'.repeat(2*1024*1024+1)}</p>`],'big.html',{type:'text/html'}));
  assert.equal((await invokeNode(new Request(`${adminOrigin}/admin/api/study-guides/${id}/revisions`,{
    method:'POST', headers:{Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken()}, body:bigHtmlForm,
  }))).status,413);

  const bigPdfBytes=new Uint8Array(24*1024*1024+1);
  bigPdfBytes.set([0x25,0x50,0x44,0x46,0x2d]);
  const bigPdfForm=new FormData();
  bigPdfForm.set('record_version',String(created.guide.record_version));
  bigPdfForm.set('version','v2');
  bigPdfForm.set('pdf',new File([bigPdfBytes],'big.pdf',{type:'application/pdf'}));
  assert.equal((await invokeNode(new Request(`${adminOrigin}/admin/api/study-guides/${id}/revisions`,{
    method:'POST', headers:{Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken()}, body:bigPdfForm,
  }))).status,413);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM study_guide_revisions WHERE guide_id=?').bind(id).first()).n,1);
  assert.equal((await bucket.list()).objects.length,2);
});

test('study guide metadata edits rotate catalog generation, reject immutable slug/stale versions with zero audit rows, and preserve concurrency invariants', async () => {
  const uploadRes=await admin('/admin/api/study-guides',{method:'POST',body:guideForm()});
  assert.equal(uploadRes.status,201);
  const draft=await uploadRes.json();
  const id=draft.guide.id;
  assert.equal(draft.has_unpublished_changes,false);

  // create_only=true rejects duplicate slug with 409; stale record_version on POST /study-guides rejects with 409.
  const dupCreateOnly=await admin('/admin/api/study-guides',{method:'POST',body:guideForm({create_only:'true'})});
  assert.equal(dupCreateOnly.status,409);
  const staleUpload=await admin('/admin/api/study-guides',{method:'POST',body:guideForm({version:'v1.1',record_version:draft.guide.record_version+5})});
  assert.equal(staleUpload.status,409);

  // Matching record_version on POST /study-guides updates draft cleanly (and bumps record_version).
  const matchedUpload=await admin('/admin/api/study-guides',{method:'POST',body:guideForm({version:'v1.1',record_version:draft.guide.record_version})});
  assert.equal(matchedUpload.status,201);
  const updatedDraft=await matchedUpload.json();
  assert.equal(updatedDraft.guide.record_version,draft.guide.record_version+1);

  // Publish draft -> has_unpublished_changes remains false.
  const pub=await read(await admin(`/admin/api/study-guides/${id}/publish`,{
    method:'POST', body:{record_version:updatedDraft.guide.record_version, revision_id:updatedDraft.guide.current_revision_id},
  }));
  assert.equal(pub.has_unpublished_changes,false);

  // Idempotent publish retry succeeds for genuine publish operation.
  const idempInitial=await admin(`/admin/api/study-guides/${id}/publish`,{
    method:'POST', body:{record_version:updatedDraft.guide.record_version, revision_id:updatedDraft.guide.current_revision_id},
  });
  assert.equal(idempInitial.status,200);

  // Immutable slug change is rejected with 400.
  assert.equal((await admin(`/admin/api/study-guides/${id}/metadata`,{
    method:'POST', body:{record_version:pub.guide.record_version,course_id:course.id,title:'Valid Title',scope:'',semester:'',slug:'other-slug'},
  })).status,400);

  // Capture catalog generation + cursor before metadata update (seed extra resources so next_cursor exists).
  const seedStatements=[];
  for(let n=1;n<=205;n++) {
    const rid=`${n.toString(16).padStart(8,'0')}-2222-4222-8222-222222222222`;
    seedStatements.push(
      db.prepare(`INSERT INTO submissions(id,course_id,type,title,semester,status,created_at,updated_at,last_operation)
        VALUES(?,?,'Summary','Filler','','published','2025-01-01T00:00:00.000Z','2025-01-01T00:00:00.000Z',?)`).bind(rid,course.id,rid),
      db.prepare(`INSERT INTO resources(id,course_id,type,title,semester,status,published_at,updated_at,published_by)
        VALUES(?,?,'Summary','Filler','','published','2025-01-01T00:00:00.000Z','2025-01-01T00:00:00.000Z','synthetic')`).bind(rid,course.id),
    );
  }
  await db.batch(seedStatements);
  const genBefore=(await db.prepare('SELECT generation FROM catalog_state WHERE singleton=1').first()).generation;
  const firstPage=await publicCatalog();
  assert.ok(firstPage.next_cursor);

  // Metadata edit updates published guide immediately and rotates catalog_state.generation.
  const metaUpdated=await read(await admin(`/admin/api/study-guides/${id}/metadata`,{
    method:'POST',
    body:{record_version:pub.guide.record_version,course_id:otherCourse.id,title:'Updated Live Guide Title',scope:'Weeks 1–10',semester:'Spring 2027'},
  }));
  assert.equal(metaUpdated.guide.record_version,pub.guide.record_version+1);
  assert.equal(metaUpdated.guide.course_id,otherCourse.id);
  assert.equal(metaUpdated.guide.title,'Updated Live Guide Title');
  assert.equal(metaUpdated.guide.scope,'Weeks 1–10');
  assert.equal(metaUpdated.guide.semester,'Spring 2027');
  assert.equal(metaUpdated.audit[0].action,'guide_updated');
  const genAfter=(await db.prepare('SELECT generation FROM catalog_state WHERE singleton=1').first()).generation;
  assert.notEqual(genAfter,genBefore);

  // Old cursor fails with 409 catalog_changed; live HTML course link and /resources reflect updated metadata.
  const staleCursorRes=await dispatch(new Request(`${publicOrigin}/resources?cursor=${firstPage.next_cursor}`));
  assert.equal(staleCursorRes.status,409);
  assert.equal((await staleCursorRes.json()).code,'catalog_changed');
  const catUpdated=await read(await dispatch(new Request(`${publicOrigin}/resources?course_id=${otherCourse.id}`)));
  assert.equal(catUpdated.resources.length,1);
  assert.equal(catUpdated.resources[0].title,'Updated Live Guide Title');
  assert.equal(catUpdated.resources[0].scope,'Weeks 1–10');
  const liveHtml=await (await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`))).text();
  assert.match(liveHtml,new RegExp(`data-guide-course[^>]*href="/\\?course=${otherCourse.id}"`));

  // Idempotent publish retry MUST NOT succeed after a metadata edit (even though metadata also logs 'guide_updated').
  const fakePubRetry=await admin(`/admin/api/study-guides/${id}/publish`,{
    method:'POST', body:{record_version:pub.guide.record_version, revision_id:pub.guide.current_revision_id},
  });
  assert.equal(fakePubRetry.status,409);

  // Stale record_version metadata edit -> 409 with ZERO new audit rows.
  const auditBeforeStale=(await db.prepare('SELECT COUNT(*) AS n FROM study_guide_audit WHERE guide_id=?').bind(id).first()).n;
  const staleMeta=await admin(`/admin/api/study-guides/${id}/metadata`,{
    method:'POST', body:{record_version:pub.guide.record_version,course_id:otherCourse.id,title:'Stale Write',scope:'',semester:''},
  });
  assert.equal(staleMeta.status,409);
  const auditAfterStale=(await db.prepare('SELECT COUNT(*) AS n FROM study_guide_audit WHERE guide_id=?').bind(id).first()).n;
  assert.equal(auditAfterStale,auditBeforeStale);

  // Duplicate-slug UNIQUE constraint race on create -> 409 (not 503).
  let batchIntercepted=false;
  const uniqueRaceDb=new Proxy(db,{
    get(target,key){
      if(key==='batch') return async stmts=>{
        if(!batchIntercepted){batchIntercepted=true;throw new Error('UNIQUE constraint failed: study_guides.slug');}
        return target.batch(stmts);
      };
      const value=target[key]; return typeof value==='function'?value.bind(target):value;
    },
  });
  const raceCreate=await invokeNode(new Request(`${adminOrigin}/admin/api/study-guides`,{
    method:'POST',
    headers:{Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken()},
    body:guideForm({slug:'unique-race-slug',create_only:'true'}),
  }),{DB:uniqueRaceDb});
  assert.equal(raceCreate.status,409);

  // Remove guide -> subsequent metadata & revision calls fail with 409 and write zero audit rows.
  const removed=await read(await admin(`/admin/api/study-guides/${id}/remove`,{
    method:'POST', body:{record_version:metaUpdated.guide.record_version, reason:'Retired'},
  }));
  const auditAtRemove=(await db.prepare('SELECT COUNT(*) AS n FROM study_guide_audit WHERE guide_id=?').bind(id).first()).n;
  assert.equal((await admin(`/admin/api/study-guides/${id}/metadata`,{
    method:'POST', body:{record_version:removed.guide.record_version,course_id:otherCourse.id,title:'Should Fail',scope:'',semester:''},
  })).status,409);
  const removedRevForm=new FormData();
  removedRevForm.set('record_version',String(removed.guide.record_version));
  removedRevForm.set('version','v2');
  removedRevForm.set('html',new File([validGuideHtml],'g.html',{type:'text/html'}));
  assert.equal((await admin(`/admin/api/study-guides/${id}/revisions`,{method:'POST',body:removedRevForm})).status,409);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM study_guide_audit WHERE guide_id=?').bind(id).first()).n,auditAtRemove);
});

test('single-artifact study guide revisions copy forward unchanged artifacts, preserve live metadata/CSP until publish, handle concurrent races, and survive cleanup failure', async () => {
  const created=await (await admin('/admin/api/study-guides',{method:'POST',body:guideForm({create_only:'true'})})).json();
  const id=created.guide.id;
  const rev1=created.guide.current_revision_id;
  const pub1=await read(await admin(`/admin/api/study-guides/${id}/publish`,{
    method:'POST', body:{record_version:created.guide.record_version, revision_id:rev1},
  }));
  assert.equal(pub1.has_unpublished_changes,false);

  // Empty revision upload (neither HTML nor PDF) -> 400.
  const emptyForm=new FormData();
  emptyForm.set('record_version',String(pub1.guide.record_version));
  emptyForm.set('version','v2');
  assert.equal((await admin(`/admin/api/study-guides/${id}/revisions`,{method:'POST',body:emptyForm})).status,400);

  // Invalid PDF-only upload -> 400 with zero orphan R2 objects.
  const badPdfForm=new FormData();
  badPdfForm.set('record_version',String(pub1.guide.record_version));
  badPdfForm.set('version','v2');
  badPdfForm.set('pdf',new File(['not-a-pdf'],'bad.pdf',{type:'application/pdf'}));
  assert.equal((await admin(`/admin/api/study-guides/${id}/revisions`,{method:'POST',body:badPdfForm})).status,400);
  assert.equal((await bucket.list()).objects.length,2);

  // HTML-only revision v2 -> copies forward existing PDF to fresh R2 key, recomputes script_sha256, keeps v1 live.
  const v2Script='console.log("study-guide-v2");';
  const v2Html=validGuideHtml.replace(guideScript, v2Script);
  const v2Form=new FormData();
  v2Form.set('record_version',String(pub1.guide.record_version));
  v2Form.set('version','v2');
  v2Form.set('html',new File([v2Html],'guide-v2.html',{type:'text/html'}));
  const v2Res=await read(await admin(`/admin/api/study-guides/${id}/revisions`,{method:'POST',body:v2Form}));
  const rev2=v2Res.guide.current_revision_id;
  assert.notEqual(rev2,rev1);
  assert.equal(v2Res.guide.published_revision_id,rev1);
  assert.equal(v2Res.guide.version,'v1');
  assert.equal(v2Res.guide.title,'Midterm Study Guide');
  assert.equal(v2Res.has_unpublished_changes,true);
  const rev2Row=v2Res.revisions.find(r=>r.id===rev2);
  assert.equal(rev2Row.script_sha256,createHash('sha256').update(v2Script).digest('base64'));
  assert.equal(rev2Row.pdf_sha256,created.revisions[0].pdf_sha256);
  // Live guide still serves v1 script CSP hash while v2 is staged.
  const liveV1=await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`));
  assert.match(liveV1.headers.get('Content-Security-Policy'),new RegExp(createHash('sha256').update(guideScript).digest('base64').replace(/[+/=]/g,'\\$&')));

  // List endpoint filters by search (title/slug/course_id) and exposes has_unpublished_changes accurately.
  const listBySlug=await read(await admin('/admin/api/study-guides?status=published&search=security-midterm'));
  assert.equal(listBySlug.study_guides.length,1);
  assert.equal(listBySlug.study_guides[0].has_unpublished_changes,true);
  const listByCourse=await read(await admin(`/admin/api/study-guides?search=${course.id}`));
  assert.equal(listByCourse.study_guides.length,1);
  assert.equal((await read(await admin('/admin/api/study-guides?search=no-such-match'))).study_guides.length,0);

  // Upload HTML-only v3 while post-commit cleanup fails -> v3 STILL returns 200 and rev2 was marked delete_pending.
  const v3Script='console.log("study-guide-v3");';
  const v3Html=validGuideHtml.replace(guideScript, v3Script);
  const v3Form=new FormData();
  v3Form.set('record_version',String(v2Res.guide.record_version));
  v3Form.set('version','v3');
  v3Form.set('html',new File([v3Html],'guide-v3.html',{type:'text/html'}));
  const failDeleteBucket=new Proxy(bucket,{
    get(target,key){
      if(key==='delete') return async()=>{throw new Error('synthetic_cleanup_delete_failure');};
      const value=target[key]; return typeof value==='function'?value.bind(target):value;
    },
  });
  const v3Resp=await invokeNode(new Request(`${adminOrigin}/admin/api/study-guides/${id}/revisions`,{
    method:'POST',
    headers:{Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken()},
    body:v3Form,
  }),{PRIVATE_FILES:failDeleteBucket});
  assert.equal(v3Resp.status,200,await v3Resp.clone().text());
  const v3Data=await v3Resp.json();
  const rev3=v3Data.guide.current_revision_id;
  assert.equal(v3Data.revisions.find(r=>r.id===rev2).status,'delete_pending');
  assert.equal(v3Data.revisions.find(r=>r.id===rev1).status,'ready');
  await db.prepare("UPDATE study_guide_revisions SET delete_after='2020-01-01T00:00:00.000Z' WHERE id=?").bind(rev2).run();
  await cleanup();
  assert.equal((await db.prepare('SELECT status FROM study_guide_revisions WHERE id=?').bind(rev2).first()).status,'deleted');

  // PDF-only v4 copies forward v3 HTML (preserving v3 script_sha256) and cleans up superseded draft v3.
  const v4Form=new FormData();
  v4Form.set('record_version',String(v3Data.guide.record_version));
  v4Form.set('version','v4');
  v4Form.set('pdf',new File(['%PDF-1.7\n%study-guide-v4'],'guide-v4.pdf',{type:'application/pdf'}));
  const v4Data=await read(await admin(`/admin/api/study-guides/${id}/revisions`,{method:'POST',body:v4Form}));
  const rev4=v4Data.guide.current_revision_id;
  assert.equal(v4Data.revisions.find(r=>r.id===rev4).script_sha256,createHash('sha256').update(v3Script).digest('base64'));
  assert.equal(v4Data.revisions.find(r=>r.id===rev3).status,'deleted');

  // Publish v4 -> updates live CSP script hash, deletes v1, clears has_unpublished_changes, and supports idempotent retry.
  const pub4=await read(await admin(`/admin/api/study-guides/${id}/publish`,{
    method:'POST', body:{record_version:v4Data.guide.record_version, revision_id:rev4},
  }));
  assert.equal(pub4.has_unpublished_changes,false);
  assert.equal((await bucket.list()).objects.length,2);
  const liveV4=await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`));
  assert.match(liveV4.headers.get('Content-Security-Policy'),new RegExp(createHash('sha256').update(v3Script).digest('base64').replace(/[+/=]/g,'\\$&')));
  assert.equal(await (await publicDownload(id)).text(),'%PDF-1.7\n%study-guide-v4');
  assert.equal((await admin(`/admin/api/study-guides/${id}/publish`,{
    method:'POST', body:{record_version:v4Data.guide.record_version, revision_id:rev4},
  })).status,200);

  // Authenticated GET + HEAD on admin files endpoint.
  for(const artifact of ['html','pdf']) {
    for(const method of ['GET','HEAD']) {
      const fRes=await admin(`/admin/api/study-guides/${id}/files/${rev4}?artifact=${artifact}`,{method});
      assert.equal(fRes.status,200);
      assert.match(fRes.headers.get('Content-Disposition'),new RegExp(`^attachment; filename="guide-data-security-midterm-v4\\.${artifact}"$`));
      assert.match(fRes.headers.get('Content-Security-Policy'),/sandbox/);
      await fRes.arrayBuffer();
    }
  }

  // Concurrent metadata edit during in-flight R2 PUT causes revision upload to return 409 without clobbering newer state.
  let injectedMeta=false;
  const raceBucket=new Proxy(bucket,{
    get(target,key){
      if(key==='put') return async(k,v,opts)=>{
        const res=await target.put(k,v,opts);
        if(!injectedMeta) {
          injectedMeta=true;
          const mRes=await admin(`/admin/api/study-guides/${id}/metadata`,{
            method:'POST',
            body:{record_version:pub4.guide.record_version,course_id:course.id,title:'Concurrent Winner',scope:'Updated',semester:''},
          });
          assert.equal(mRes.status,200);
        }
        return res;
      };
      const value=target[key]; return typeof value==='function'?value.bind(target):value;
    },
  });
  const auditBeforeRace=(await db.prepare('SELECT COUNT(*) AS n FROM study_guide_audit WHERE guide_id=?').bind(id).first()).n;
  const racedForm=new FormData();
  racedForm.set('record_version',String(pub4.guide.record_version));
  racedForm.set('version','v5');
  racedForm.set('pdf',new File(['%PDF-1.7\n%raced'],'raced.pdf',{type:'application/pdf'}));
  const racedResp=await invokeNode(new Request(`${adminOrigin}/admin/api/study-guides/${id}/revisions`,{
    method:'POST',
    headers:{Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken()},
    body:racedForm,
  }),{PRIVATE_FILES:raceBucket});
  assert.equal(racedResp.status,409);
  const afterRaceRow=await db.prepare('SELECT title,record_version,last_operation FROM study_guides WHERE id=?').bind(id).first();
  assert.equal(afterRaceRow.title,'Concurrent Winner');
  assert.equal(afterRaceRow.record_version,pub4.guide.record_version+1);
  assert.match(afterRaceRow.last_operation,/^metadata:/);
  // Only the metadata update added an audit row; zero orphan guide_uploaded or guide_upload_abandoned rows were written.
  const auditsAfterRace=(await db.prepare('SELECT action,operation_id FROM study_guide_audit WHERE guide_id=? ORDER BY id DESC').bind(id).all()).results;
  assert.equal(auditsAfterRace.length,auditBeforeRace+1);
  assert.equal(auditsAfterRace[0].action,'guide_updated');
  assert.equal(auditsAfterRace[0].operation_id,afterRaceRow.last_operation);
  assert.equal((await bucket.list()).objects.length,2);

  // R2 PUT failure returns 502, records guide_upload_abandoned, and preserves live published guide.
  const failPutBucket=new Proxy(bucket,{
    get(target,key){
      if(key==='put') return async()=>{throw new Error('synthetic_r2_put_failure');};
      const value=target[key]; return typeof value==='function'?value.bind(target):value;
    },
  });
  const failPutForm=new FormData();
  failPutForm.set('record_version',String(afterRaceRow.record_version));
  failPutForm.set('version','v5');
  failPutForm.set('pdf',new File(['%PDF-1.7\n%fail'],'fail.pdf',{type:'application/pdf'}));
  const failPutResp=await invokeNode(new Request(`${adminOrigin}/admin/api/study-guides/${id}/revisions`,{
    method:'POST',
    headers:{Origin:adminOrigin,'X-Requested-With':'root-admin','Cf-Access-Jwt-Assertion':await adminToken()},
    body:failPutForm,
  }),{PRIVATE_FILES:failPutBucket});
  assert.equal(failPutResp.status,502);
  const afterFail=await read(await admin(`/admin/api/study-guides/${id}`));
  assert.equal(afterFail.guide.published_revision_id,rev4);
  assert.equal(afterFail.audit[0].action,'guide_upload_abandoned');
  assert.equal(await (await publicDownload(id)).text(),'%PDF-1.7\n%study-guide-v4');

  // Unpublish + remove lifecycle regression check.
  const unpub=await read(await admin(`/admin/api/study-guides/${id}/unpublish`,{
    method:'POST', body:{record_version:afterFail.guide.record_version, reason:'Hold'},
  }));
  assert.equal((await dispatch(new Request(`${studentOrigin}/guides/data-security-midterm`))).status,404);
  assert.equal((await publicDownload(id)).status,404);
  const removed=await read(await admin(`/admin/api/study-guides/${id}/remove`,{
    method:'POST', body:{record_version:unpub.guide.record_version, reason:'Done'},
  }));
  assert.equal(removed.guide.status,'removed');
  assert.equal((await bucket.list()).objects.length,0);
});

test('external-CSS and legacy inline-CSS study guides both validate and serve cleanly while external stylesheet URLs are rejected', async () => {
  const externalCssGuideHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>External CSS Guide — root/archive</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="preload" href="/assets/fonts/barlow-semi-condensed-latin-700-normal.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/assets/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/styles.css?v=ux-2">
  <link rel="stylesheet" href="/guide.css?v=guide-1">
</head>
<body class="guide-page">
  <header>
    <a data-guide-home href="/">root/archive</a>
    <a data-guide-course href="/?course=0403272">Course page</a>
    <a data-guide-about href="/?view=about">About root</a>
    <a data-export-pdf href="#print">Export PDF</a>
  </header>
  <main><h1>External CSS Guide</h1></main>
  <script>${guideScript}</script>
</body>
</html>`;

  for (const badLinkHtml of [
    '<!doctype html><html><head><link rel="stylesheet" href="https://evil.invalid/x.css"></head><body></body></html>',
    '<!doctype html><html><head><link rel="stylesheet" href="//evil.invalid/x.css"></head><body></body></html>',
  ]) {
    const res = await admin('/admin/api/study-guides', {
      method: 'POST',
      body: guideForm({slug: 'bad-ext-link-guide', html: new File([badLinkHtml], 'bad.html', {type: 'text/html'})}),
    });
    assert.equal(res.status, 400);
  }

  // (a) New external-CSS guide linking /styles.css and /guide.css validates, publishes, and serves expected headers & links.
  const extCreate = await admin('/admin/api/study-guides', {
    method: 'POST',
    body: guideForm({
      slug: 'external-css-guide',
      create_only: 'true',
      html: new File([externalCssGuideHtml], 'ext.html', {type: 'text/html'}),
    }),
  });
  assert.equal(extCreate.status, 201, await extCreate.clone().text());
  const extDraft = await extCreate.json();
  const extPub = await read(await admin(`/admin/api/study-guides/${extDraft.guide.id}/publish`, {
    method: 'POST',
    body: {record_version: extDraft.guide.record_version, revision_id: extDraft.guide.current_revision_id},
  }));
  assert.equal(extPub.guide.status, 'published');

  const extRes = await dispatch(new Request(`${studentOrigin}/guides/external-css-guide`));
  assert.equal(extRes.status, 200);
  const expectedHash = createHash('sha256').update(guideScript).digest('base64');
  assert.equal(
    extRes.headers.get('Content-Security-Policy'),
    `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'sha256-${expectedHash}'; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`
  );
  const extBody = await extRes.text();
  assert.match(extBody, /<link rel="stylesheet" href="\/styles\.css\?v=ux-2">/);
  assert.match(extBody, /<link rel="stylesheet" href="\/guide\.css\?v=guide-1">/);
  assert.match(extBody, new RegExp(`href="${publicOrigin}/download/${extDraft.guide.id}"`));
  assert.match(extBody, /data-hosted-pdf="1"/);

  // (b) Legacy inline-<style> guide still validates, publishes, and serves under style-src 'self' 'unsafe-inline'.
  const legCreate = await admin('/admin/api/study-guides', {
    method: 'POST',
    body: guideForm({slug: 'legacy-inline-guide', create_only: 'true'}),
  });
  assert.equal(legCreate.status, 201, await legCreate.clone().text());
  const legDraft = await legCreate.json();
  await read(await admin(`/admin/api/study-guides/${legDraft.guide.id}/publish`, {
    method: 'POST',
    body: {record_version: legDraft.guide.record_version, revision_id: legDraft.guide.current_revision_id},
  }));
  const legRes = await dispatch(new Request(`${studentOrigin}/guides/legacy-inline-guide`));
  assert.equal(legRes.status, 200);
  assert.match(legRes.headers.get('Content-Security-Policy'), /style-src 'self' 'unsafe-inline'/);
  assert.match(await legRes.text(), /<style>@font-face/);

  // Clean up test guides so R2 stays tidy.
  await read(await admin(`/admin/api/study-guides/${extDraft.guide.id}/remove`, {
    method: 'POST', body: {record_version: extPub.guide.record_version, reason: 'Cleanup'},
  }));
  const legDetail = await read(await admin(`/admin/api/study-guides/${legDraft.guide.id}`));
  await read(await admin(`/admin/api/study-guides/${legDraft.guide.id}/remove`, {
    method: 'POST', body: {record_version: legDetail.guide.record_version, reason: 'Cleanup'},
  }));
  assert.equal((await bucket.list()).objects.length, 0);
});

function buildQuizHtml(courseId, overrides = {}) {
  const data = {
    schemaVersion: 1,
    meta: {
      courseId,
      title: overrides.title || 'Ethical Hacking Midterm Simulator',
      scope: overrides.scope || 'Ch 1–3',
      durationMinutes: overrides.durationMinutes ?? 45,
      warningSeconds: 300,
    },
    sections: [
      {id: 'A', kicker: 'Section A', title: 'Foundations'},
    ],
    questions: overrides.questions || [
      {
        id: 'Q1',
        section: 'A',
        topic: 'Authorization',
        marks: 2,
        prompt: 'What is required before testing?',
        subparts: [
          {
            id: 'Q1_a',
            type: 'mcq',
            marks: 2,
            options: [
              {key: 'A', text: 'Nothing'},
              {key: 'B', text: 'Written authorization'},
            ],
            correct: 'B',
            winningText: 'B) Written authorization',
            citation: '[Ch 1, Slide 12]',
            explanation: 'Written permission is mandatory.',
          },
        ],
      },
    ],
  };
  const jsonText = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Quiz Fixture</title>
  <link rel="stylesheet" href="/styles.css?v=ux-2">
  <link rel="stylesheet" href="/quiz.css?v=quiz-1">
</head>
<body class="quiz-page">
  <header class="masthead">
    <a data-quiz-home href="#top">root/archive</a>
    <a data-quiz-course href="/?course=0000000">Course page</a>
    <a data-quiz-about href="#about">About root</a>
  </header>
  <div id="quiz-control-bar"></div>
  <main id="quiz-app"></main>
  <script type="application/json" id="quiz-data">${jsonText}</script>
  <script src="/quiz-engine.js?v=quiz-1" defer></script>
</body>
</html>`;
}

function quizForm(patch = {}) {
  const data = new FormData();
  const cid = patch.course_id ?? course.id;
  for (const [k, v] of Object.entries({
    course_id: cid,
    slug: 'ethical-hacking-midterm-simulator',
    title: 'Ethical Hacking Midterm Simulator',
    scope: 'Ch 1–3',
    semester: '',
    version: 'v1',
    html: new File([buildQuizHtml(cid)], 'quiz.html', {type: 'text/html'}),
    ...patch,
  })) {
    if (v !== undefined) data.set(k, v);
  }
  return data;
}

test('quizzes enforce strict CSP and HTML/JSON contract, auth/CSRF/limits, HTMLRewriter links, analytics, catalog generation, and cleanup', async () => {
  // Anonymous / student / wrong-host requests to admin endpoints fail closed.
  for (const jwt of ['', await studentToken(), await adminToken({email: studentEmail}), await adminToken({}, wrongKey)]) {
    assert.ok([401, 403].includes((await admin('/admin/api/quizzes', {jwt})).status));
    assert.ok([401, 403].includes((await admin('/admin/api/quizzes', {method: 'POST', body: quizForm(), jwt})).status));
  }
  assert.equal((await dispatch(new Request(`${publicOrigin}/admin/api/quizzes`, {
    headers: {'Cf-Access-Jwt-Assertion': await adminToken()},
  }))).status, 404);

  // Reject unsafe quiz HTML variants (inline <script>, <style>, onclick, Tailwind CDN, mismatched courseId, bad regex).
  for (const badHtml of [
    buildQuizHtml(course.id).replace('<main id="quiz-app"></main>', '<main id="quiz-app" onclick="x()"></main>'),
    buildQuizHtml(course.id).replace('</head>', '<style>body{}</style></head>'),
    buildQuizHtml(course.id).replace('</head>', '<link rel="stylesheet" href="https://cdn.tailwindcss.com"></head>'),
    buildQuizHtml(course.id).replace('</body>', '<script>alert(1)</script></body>'),
    buildQuizHtml(otherCourse.id),
  ]) {
    const badRes = await admin('/admin/api/quizzes', {
      method: 'POST',
      body: quizForm({html: new File([badHtml], 'bad-quiz.html', {type: 'text/html'})}),
    });
    assert.equal(badRes.status, 400);
  }
  assert.equal((await bucket.list()).objects.length, 0);

  // Create draft quiz via create_only=true -> unpublished slug stays 404.
  const createRes = await admin('/admin/api/quizzes', {
    method: 'POST',
    body: quizForm({create_only: 'true'}),
  });
  assert.equal(createRes.status, 201, await createRes.clone().text());
  const created = await createRes.json();
  const id = created.quiz.id;
  const rev1 = created.quiz.current_revision_id;
  assert.equal(created.quiz.status, 'draft');
  assert.equal(created.quiz.item_count, 1);
  assert.equal(created.quiz.total_marks, 2);
  assert.equal(created.quiz.duration_minutes, 45);
  assert.equal(created.public_quiz_url, null);
  assert.equal((await dispatch(new Request(`${studentOrigin}/quizzes/ethical-hacking-midterm-simulator`))).status, 404);

  // CSRF / Origin / size limit checks on quiz admin mutations.
  assert.equal((await dispatch(new Request(`${adminOrigin}/admin/api/quizzes/${id}/metadata`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'Cf-Access-Jwt-Assertion': await adminToken(), Origin: adminOrigin},
    body: JSON.stringify({record_version: created.quiz.record_version, course_id: course.id, title: 'Updated', scope: '', semester: ''}),
  }))).status, 403);
  const bigHtml = `<!doctype html><html><body>${'a'.repeat(2 * 1024 * 1024 + 1)}</body></html>`;
  const bigForm = new FormData();
  bigForm.set('record_version', String(created.quiz.record_version));
  bigForm.set('version', 'v2');
  bigForm.set('html', new File([bigHtml], 'big.html', {type: 'text/html'}));
  assert.equal((await invokeNode(new Request(`${adminOrigin}/admin/api/quizzes/${id}/revisions`, {
    method: 'POST',
    headers: {Origin: adminOrigin, 'X-Requested-With': 'root-admin', 'Cf-Access-Jwt-Assertion': await adminToken()},
    body: bigForm,
  }))).status, 413);

  // Publish draft -> public route serves HTML under strict CSP (no unsafe-inline) with rewritten links.
  const pub = await read(await admin(`/admin/api/quizzes/${id}/publish`, {
    method: 'POST',
    body: {record_version: created.quiz.record_version, revision_id: rev1},
  }));
  assert.equal(pub.quiz.status, 'published');
  assert.equal(pub.public_quiz_url, `${studentOrigin}/quizzes/ethical-hacking-midterm-simulator`);

  // Idempotent publish retry succeeds.
  const idempPub = await admin(`/admin/api/quizzes/${id}/publish`, {
    method: 'POST',
    body: {record_version: created.quiz.record_version, revision_id: rev1},
  });
  assert.equal(idempPub.status, 200);

  // Trailing slash returns 308 canonical redirect.
  const slashRes = await dispatch(new Request(`${studentOrigin}/quizzes/ethical-hacking-midterm-simulator/`, {redirect: 'manual'}));
  assert.equal(slashRes.status, 308);
  assert.equal(slashRes.headers.get('Location'), `${studentOrigin}/quizzes/ethical-hacking-midterm-simulator`);

  // HEAD and prefetch do not increment view_count; real GET increments view_count.
  const headRes = await dispatch(new Request(`${studentOrigin}/quizzes/ethical-hacking-midterm-simulator`, {method: 'HEAD'}));
  assert.equal(headRes.status, 200);
  const prefetchRes = await dispatch(new Request(`${studentOrigin}/quizzes/ethical-hacking-midterm-simulator`, {
    headers: {'Sec-Purpose': 'prefetch'},
  }));
  assert.equal(prefetchRes.status, 200);

  const liveRes = await dispatch(new Request(`${studentOrigin}/quizzes/ethical-hacking-midterm-simulator`));
  assert.equal(liveRes.status, 200);
  assert.equal(
    liveRes.headers.get('Content-Security-Policy'),
    "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"
  );
  assert.equal(liveRes.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
  assert.match(liveRes.headers.get('Cache-Control'), /no-store/);
  const liveBody = await liveRes.text();
  assert.match(liveBody, new RegExp(`data-quiz-course[^>]*href="/\\?course=${course.id}"`));
  assert.match(liveBody, /data-quiz-home[^>]*href="\/"/);
  assert.match(liveBody, /data-quiz-about[^>]*href="\/\?view=about"/);

  // Wait briefly for ctx.waitUntil(recordQuizView) to commit.
  const viewDeadline = Date.now() + 3000;
  while (Date.now() < viewDeadline && (await db.prepare('SELECT view_count FROM quizzes WHERE id=?').bind(id).first()).view_count !== 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal((await db.prepare('SELECT view_count FROM quizzes WHERE id=?').bind(id).first()).view_count, 1);

  // Public /resources returns Quiz with asset_url: null and quiz_url, and omits view_count.
  const cat = await publicCatalog();
  assert.equal(cat.resources.length, 1);
  assert.deepEqual(cat.resources[0], {
    id,
    course_id: course.id,
    type: 'Quiz',
    title: 'Ethical Hacking Midterm Simulator',
    semester: '',
    contributor: null,
    created_at: pub.quiz.published_at,
    asset_url: null,
    quiz_url: `${studentOrigin}/quizzes/ethical-hacking-midterm-simulator`,
    scope: 'Ch 1–3',
    version: 'v1',
    item_count: 1,
    total_marks: 2,
    duration_minutes: 45,
  });

  // Protected analytics reports quiz view count without inflating download counts.
  const stats = await readAnalytics();
  assert.equal(stats.overview.total_downloads, 0);
  assert.equal(stats.overview.total_guide_views, 0);
  assert.equal(stats.overview.total_quiz_views, 1);
  assert.equal(stats.overview.published_resources, 1);
  assert.equal(stats.overview.published_quizzes, 1);
  assert.deepEqual(stats.courses, [{course_id: course.id, download_count: 0, published_download_count: 0, guide_view_count: 0, quiz_view_count: 1}]);
  assert.equal(stats.resources[0].type, 'Quiz');
  assert.equal(stats.resources[0].view_count, 1);
  assert.equal(stats.resources[0].download_count, 0);

  // Metadata edit updates course_id, rotates catalog generation, and updates live HTMLRewriter course link.
  const genBefore = await catalogGeneration();
  const metaUpd = await read(await admin(`/admin/api/quizzes/${id}/metadata`, {
    method: 'POST',
    body: {record_version: pub.quiz.record_version, course_id: otherCourse.id, title: 'Updated Quiz Title', scope: 'Weeks 1–5', semester: 'Fall 2026'},
  }));
  assert.notEqual(await catalogGeneration(), genBefore);
  assert.equal(metaUpd.quiz.course_id, otherCourse.id);
  const updatedHtml = await (await dispatch(new Request(`${studentOrigin}/quizzes/ethical-hacking-midterm-simulator`))).text();
  assert.match(updatedHtml, new RegExp(`data-quiz-course[^>]*href="/\\?course=${otherCourse.id}"`));

  // Upload v2 revision with 2 items / 3 marks while v1 remains live until publish.
  const v2Html = buildQuizHtml(otherCourse.id, {
    durationMinutes: 30,
    questions: [
      {
        id: 'Q1', section: 'A', topic: 'Topic 1', marks: 3, prompt: 'Two-part prompt',
        subparts: [
          {id: 'Q1_a', label: '1a', type: 'mcq', marks: 1, options: [{key: 'A', text: 'One'}, {key: 'B', text: 'Two'}], correct: 'A', winningText: 'A) One', citation: '[Ch 1]', explanation: 'Exp 1'},
          {id: 'Q1_b', label: '1b', type: 'command', marks: 2, validation: {normalize: ['trim'], allMatch: [{pattern: '^nmap\\b'}]}, winningText: 'nmap', citation: '[Ch 3]', explanation: 'Exp 2'},
        ],
      },
    ],
  });
  const revForm = new FormData();
  revForm.set('record_version', String(metaUpd.quiz.record_version));
  revForm.set('version', 'v2');
  revForm.set('html', new File([v2Html], 'quiz-v2.html', {type: 'text/html'}));
  const revRes = await read(await admin(`/admin/api/quizzes/${id}/revisions`, {method: 'POST', body: revForm}));
  const rev2 = revRes.quiz.current_revision_id;
  assert.equal(revRes.has_unpublished_changes, true);
  assert.equal(revRes.quiz.version, 'v1');
  assert.equal(revRes.quiz.total_marks, 2);

  // Admin file download serves private HTML with sandbox FILE_CSP.
  const adminFileRes = await admin(`/admin/api/quizzes/${id}/files/${rev2}`);
  assert.equal(adminFileRes.status, 200);
  assert.match(adminFileRes.headers.get('Content-Security-Policy'), /sandbox/);
  assert.equal(adminFileRes.headers.get('Content-Disposition'), 'attachment; filename="quiz-ethical-hacking-midterm-simulator-v2.html"');

  // Publish v2 -> promotes v2 item_count/total_marks/duration_minutes and cleans up rev1 R2 object.
  const pub2 = await read(await admin(`/admin/api/quizzes/${id}/publish`, {
    method: 'POST',
    body: {record_version: revRes.quiz.record_version, revision_id: rev2},
  }));
  assert.equal(pub2.quiz.version, 'v2');
  assert.equal(pub2.quiz.item_count, 2);
  assert.equal(pub2.quiz.total_marks, 3);
  assert.equal(pub2.quiz.duration_minutes, 30);
  assert.equal((await bucket.list()).objects.length, 1);

  // Unpublish revokes /quizzes/:slug and /resources while retaining private R2 object; remove deletes R2 object cleanly.
  const unpub = await read(await admin(`/admin/api/quizzes/${id}/unpublish`, {
    method: 'POST',
    body: {record_version: pub2.quiz.record_version, reason: 'Reviewing update'},
  }));
  assert.equal(unpub.quiz.status, 'unpublished');
  assert.equal((await dispatch(new Request(`${studentOrigin}/quizzes/ethical-hacking-midterm-simulator`))).status, 404);
  assert.equal((await publicCatalog()).resources.length, 0);
  assert.equal((await bucket.list()).objects.length, 1);

  // Run cleanup inventory sweep while object is active -> must NOT log unassociated object error.
  await cleanup();
  assert.equal((await bucket.list()).objects.length, 1);

  const removed = await read(await admin(`/admin/api/quizzes/${id}/remove`, {
    method: 'POST',
    body: {record_version: unpub.quiz.record_version, reason: 'Retired fixture'},
  }));
  assert.equal(removed.quiz.status, 'removed');
  assert.equal(removed.quiz.title, 'Removed material');
  assert.equal((await bucket.list()).objects.length, 0);
});

