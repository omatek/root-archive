import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve, extname, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {deflateSync} from 'node:zlib';
import {chromium} from 'playwright';

// Browser tests use synthetic API responses and generated images. No live Access,
// Cloudflare, Google, storage or third-party conversion request is made.
const root=resolve(fileURLToPath(new URL('../../admin/',import.meta.url)));
const course=JSON.parse(await readFile(new URL('../../site/courses.json',import.meta.url)))[0];
const id='11111111-1111-4111-8111-111111111111', revision='22222222-2222-4222-8222-222222222222';
const secondRevision='33333333-3333-4333-8333-333333333333';
let server,browser,origin;
function crc32(bytes){let value=0xffffffff;for(const b of bytes){value^=b;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}return (value^0xffffffff)>>>0;}
function chunk(type,data){const label=Buffer.from(type),body=Buffer.concat([label,data]),out=Buffer.alloc(data.length+12);out.writeUInt32BE(data.length);body.copy(out,4);out.writeUInt32BE(crc32(body),out.length-4);return out;}
function png(width=8,height=6){
  const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
  const pixels=Buffer.alloc((width*3+1)*height);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){const at=y*(width*3+1)+1+x*3;pixels[at]=200;pixels[at+1]=120;pixels[at+2]=40;}
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('tEXt',Buffer.from('Comment\0private-student-number-synthetic')),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}
const image=png();
const axeSource=await readFile(new URL('../../node_modules/axe-core/axe.min.js',import.meta.url),'utf8');
function fixture(){return {submission:{id,course_id:course.id,type:'Summary',title:'Synthetic scan',semester:'Fall 2026',contributor:null,contributor_email:'synthetic@std.aum.edu.jo',contributor_sub:'synthetic',created_at:'2026-11-01T10:00:00Z',updated_at:'2026-11-01T10:00:00Z',status:'pending',version:1,original_revision_id:revision,candidate_revision_id:revision,reason:null},revisions:[{id:revision,mime:'image/png',filename:'synthetic.png',size:image.length,status:'ready',created_at:'2026-11-01T10:00:00Z',created_by:'student',kind:'original'}],audit:[{action:'submission_received',actor:'student',created_at:'2026-11-01T10:00:00Z'}],published:null};}
before(async()=>{
  server=createServer(async(req,res)=>{
    const path=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://localhost').pathname));
    if(path!==root&&!path.startsWith(root+sep)){res.writeHead(403).end();return;}
    try{const file=path===root?resolve(root,'index.html'):path;const bytes=await readFile(file);res.setHeader('Content-Type',({'.html':'text/html','.mjs':'text/javascript','.css':'text/css','.json':'application/json','.woff2':'font/woff2'})[extname(file)]||'application/octet-stream');res.end(bytes);}catch{res.writeHead(404).end();}
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));origin=`http://127.0.0.1:${server.address().port}`;
  browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE||undefined,args:['--no-sandbox']});
});
after(async()=>{await browser?.close();await new Promise(done=>server?.close(done));});
async function setup(options={}){
  const context=await browser.newContext({viewport:options.mobile?{width:390,height:844}:{width:1440,height:1000}}),page=await context.newPage();
  let record=fixture(),metadataFailures=options.metadataFailures||0,guideMetadataFailures=options.guideMetadataFailures||0;
  let sessionNetworkFailures=options.sessionNetworkFailures||0,coursesFailures=options.coursesFailures||0;
  const courseList=options.courses || [course];
  const guides=new Map();
  for (const g of options.guides || []) guides.set(g.guide.id, structuredClone(g));
  const guideHtmlMap=new Map(Object.entries(options.guideHtml || {}));
  let guideSeq=10;
  const calls=[],errors=[];
  if(options.title)record.submission.title=options.title;
  if(options.operatorImport){
    Object.assign(record.submission,{contributor:null,contributor_email:null,contributor_sub:null});
    record.operator_import={operator_email:'operator@example.invalid',attested_at:'2026-11-17T10:00:00Z',operation_id:'44444444-4444-4444-8444-444444444444',attestation_text:'Operator-attested permission-based import; no public credit.'};
  }
  const guidePayload=(entry)=>{
    const g=entry.guide;
    const published=g.status==='published';
    return {
      ...entry,
      public_guide_url:published?`https://archive.example.invalid/guides/${g.slug}`:null,
      public_pdf_url:published?`https://downloads.example.invalid/download/${g.id}`:null,
      has_unpublished_changes:Boolean(g.published_revision_id && g.current_revision_id && g.current_revision_id!==g.published_revision_id),
    };
  };
  page.on('pageerror',error=>errors.push(error.message));page.on('dialog',dialog=>dialog.accept());
  await context.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin==='https://downloads.example.invalid'){
      const targetId=url.pathname.slice('/download/'.length);
      const guideEntry=guides.get(targetId);
      const ok=guideEntry ? guideEntry.guide.status==='published' : record.submission.status==='published';
      return route.fulfill({status:ok?200:404,headers:{'Access-Control-Allow-Origin':'*','Cache-Control':'no-store'},body:''});
    }
    if(url.origin!==origin)return route.abort();
    if(options.mockAccess && req.isNavigationRequest()) {
      const resetPath='/cdn-cgi/access/logout?returnTo='+encodeURIComponent(origin+'/');
      if(url.pathname+url.search===resetPath) {
        options.denySession=false;options.denyWrites=false;
        return route.fulfill({contentType:'text/html',body:'Mock Access sign-in complete'});
      }
      if(url.pathname==='/' && options.denySession)return route.fulfill({status:401,contentType:'text/html',
        body:`<a href="${resetPath}">Sign in again with Cloudflare Access</a>`});
    }
    if(!url.pathname.startsWith('/admin/api'))return route.continue();
    calls.push({path:url.pathname,method:req.method(),headers:req.headers(),body:req.postData()});
    const json=(body,status=200)=>route.fulfill({status,json:body});
    const path=url.pathname.slice('/admin/api'.length);
    if(path==='/session'){
      if(sessionNetworkFailures-->0)return route.abort();
      return json(options.denySession?{error:'Forbidden'}:{email:'moderator@example.invalid'},options.denySession?403:200);
    }
    if(path==='/courses')return coursesFailures-->0?json({error:'Course service unavailable'},503):json({courses:courseList});
    if(path==='/analytics')return json(options.analytics || {}, options.analytics ? 200 : 404);
    if(path==='/submissions')return options.denyQueue?json({error:'Session expired'},401):json({submissions:[record.submission],next_cursor:null});
    if(path==='/cleanup')return json({success:true});

    if(path==='/study-guides'){
      if(req.method()==='GET'){
        const status=url.searchParams.get('status')||'';
        const search=(url.searchParams.get('search')||'').trim().toLowerCase();
        const list=[...guides.values()].map(guidePayload)
          .filter(p=>(!status||p.guide.status===status)&&(!search||[p.guide.title,p.guide.slug,p.guide.course_id].some(v=>v.toLowerCase().includes(search))))
          .map(p=>({...p.guide,public_guide_url:p.public_guide_url,public_pdf_url:p.public_pdf_url,has_unpublished_changes:p.has_unpublished_changes}));
        return json({study_guides:list});
      }
      if(options.denyWrites&&req.method()==='POST')return json({error:'Session expired'},401);
      if(req.method()==='POST'){
        const form=await new Response(req.postDataBuffer(),{headers:{'content-type':req.headers()['content-type']}}).formData();
        const slug=String(form.get('slug'));
        if(form.get('create_only')==='true'&&[...guides.values()].some(g=>g.guide.slug===slug))return json({error:'Slug exists'},409);
        const gid=`aaaa0000-0000-4000-8000-${String(++guideSeq).padStart(12,'0')}`;
        const revId=`bbbb0000-0000-4000-8000-${String(guideSeq).padStart(12,'0')}`;
        const htmlFile=form.get('html');
        const htmlText=await htmlFile.text();
        guideHtmlMap.set(revId,htmlText);
        const pdfFile=form.get('pdf');
        const entry={
          guide:{id:gid,slug,course_id:String(form.get('course_id')),title:String(form.get('title')),scope:String(form.get('scope')||''),semester:String(form.get('semester')||''),version:String(form.get('version')),status:'draft',record_version:1,current_revision_id:revId,published_revision_id:null,view_count:0,download_count:0,created_at:'2026-12-01T10:00:00Z',published_at:null,updated_at:'2026-12-01T10:00:00Z',published_by:'moderator@example.invalid',reason:null},
          revisions:[{id:revId,version_label:String(form.get('version')),html_size:htmlFile.size,html_sha256:'a'.repeat(64),script_sha256:'A'.repeat(43)+'=',pdf_size:pdfFile.size,pdf_sha256:'b'.repeat(64),status:'ready',created_at:'2026-12-01T10:00:00Z',created_by:'moderator@example.invalid',delete_attempts:0,last_delete_error:null}],
          audit:[{action:'guide_uploaded',actor:'moderator@example.invalid',created_at:'2026-12-01T10:00:00Z',reason:null}],
        };
        guides.set(gid,entry);
        return json(guidePayload(entry),201);
      }
    }
    const gm=/^\/study-guides\/([^/]+)(?:\/(.*))?$/.exec(path);
    if(gm){
      const [,gid,sub]=gm;
      const entry=guides.get(gid);
      if(!entry)return json({error:'Not found'},404);
      if(!sub&&req.method()==='GET')return json(guidePayload(entry));
      if(sub?.startsWith('files/')){
        const revId=sub.slice(6),artifact=url.searchParams.get('artifact');
        if(artifact==='html')return route.fulfill({contentType:'text/html; charset=utf-8',headers:{'Content-Disposition':'attachment; filename="guide.html"','Content-Security-Policy':"default-src 'none'; sandbox"},body:guideHtmlMap.get(revId)||'<!doctype html><title>Guide</title><h1>Empty</h1>'});
        return route.fulfill({contentType:'application/pdf',headers:{'Content-Disposition':'attachment; filename="guide.pdf"'},body:'%PDF-1.7\n%mock'});
      }
      if(options.denyWrites&&req.method()==='POST')return json({error:'Session expired'},401);
      if(sub==='metadata'){
        if(guideMetadataFailures-->0)return json({success:false,error:'Changed'},409);
        const body=req.postDataJSON();assert.equal(body.record_version,entry.guide.record_version);
        for(const k of ['course_id','title','scope','semester'])entry.guide[k]=body[k];
        entry.guide.record_version++;entry.guide.updated_at='2026-12-02T10:00:00Z';
        entry.audit.unshift({action:'guide_updated',actor:'moderator@example.invalid',created_at:'2026-12-02T10:00:00Z',reason:'Metadata updated'});
        return json(guidePayload(entry));
      }
      if(sub==='revisions'){
        const form=await new Response(req.postDataBuffer(),{headers:{'content-type':req.headers()['content-type']}}).formData();
        assert.equal(Number(form.get('record_version')),entry.guide.record_version);
        const newRevId=`cccc0000-0000-4000-8000-${String(++guideSeq).padStart(12,'0')}`;
        const prevRev=entry.revisions.find(r=>r.id===entry.guide.current_revision_id)||entry.revisions.at(-1);
        const htmlFile=form.get('html'),pdfFile=form.get('pdf');
        const htmlText=htmlFile ? await htmlFile.text() : (guideHtmlMap.get(prevRev.id)||'<!doctype html><h1>Prev</h1>');
        guideHtmlMap.set(newRevId,htmlText);
        const ver=String(form.get('version'));
        entry.revisions.push({id:newRevId,version_label:ver,html_size:Buffer.byteLength(htmlText),html_sha256:'c'.repeat(64),script_sha256:prevRev?.script_sha256??null,pdf_size:pdfFile?pdfFile.size:prevRev.pdf_size,pdf_sha256:pdfFile?'d'.repeat(64):prevRev.pdf_sha256,status:'ready',created_at:'2026-12-02T11:00:00Z',created_by:'moderator@example.invalid',delete_attempts:0,last_delete_error:null});
        entry.guide.current_revision_id=newRevId;
        if(entry.guide.status==='draft')entry.guide.version=ver;
        entry.guide.record_version++;entry.guide.updated_at='2026-12-02T11:00:00Z';
        entry.audit.unshift({action:'guide_uploaded',actor:'moderator@example.invalid',created_at:'2026-12-02T11:00:00Z',reason:null});
        return json(guidePayload(entry));
      }
      const body=req.postDataJSON();assert.equal(body.record_version,entry.guide.record_version);
      if(sub==='publish'){
        const rev=entry.revisions.find(r=>r.id===body.revision_id);
        entry.guide.status='published';entry.guide.published_revision_id=body.revision_id;entry.guide.version=rev.version_label;entry.guide.reason=null;
        entry.guide.record_version++;entry.guide.published_at??='2026-12-02T12:00:00Z';entry.guide.updated_at='2026-12-02T12:00:00Z';
        entry.audit.unshift({action:'guide_published',actor:'moderator@example.invalid',created_at:'2026-12-02T12:00:00Z',reason:null});
        return json(guidePayload(entry));
      }
      if(sub==='unpublish'){
        entry.guide.status='unpublished';entry.guide.reason=body.reason;entry.guide.record_version++;entry.guide.updated_at='2026-12-02T13:00:00Z';
        entry.audit.unshift({action:'guide_unpublished',actor:'moderator@example.invalid',created_at:'2026-12-02T13:00:00Z',reason:body.reason});
        return json(guidePayload(entry));
      }
      if(sub==='remove'){
        entry.guide.status='removed';entry.guide.title='Removed material';entry.guide.scope='';entry.guide.semester='';
        entry.guide.current_revision_id=null;entry.guide.published_revision_id=null;entry.guide.reason=body.reason;
        entry.guide.record_version++;entry.guide.updated_at='2026-12-02T14:00:00Z';
        for(const r of entry.revisions)r.status='delete_pending';
        entry.audit.unshift({action:'guide_removed',actor:'moderator@example.invalid',created_at:'2026-12-02T14:00:00Z',reason:body.reason});
        return json(guidePayload(entry));
      }
    }

    if(path===`/submissions/${id}`)return json(record);
    if(path.startsWith(`/submissions/${id}/files/`))return route.fulfill({contentType:'image/png',body:image});
    if(options.denyWrites&&req.method()==='POST')return json({error:'Session expired'},401);
    const action=path.split('/').at(-1);
    if(action==='metadata'&&metadataFailures-->0)return json({success:false,error:'Changed'},409);
    if(action==='revisions'){
      record.revisions.push({id:secondRevision,mime:'image/png',filename:'cleaned-resource.png',size:image.length,status:'ready',created_at:'2026-11-02T10:00:00Z',created_by:'moderator@example.invalid',kind:'replacement'});record.submission.candidate_revision_id=secondRevision;
    }else{
      const body=req.postDataJSON();assert.equal(body.version,record.submission.version);
      if(action==='metadata')for(const key of ['title','course_id','type','semester','contributor'])record.submission[key]=body[key];
      if(action==='review')record.submission.status='under_review';
      if(action==='approve'){
        assert.equal(body.revision_id,record.submission.candidate_revision_id);record.submission.status='published';
        record.published={...record.submission,revision_id:body.revision_id,published_at:'2026-11-02T10:00:00Z',asset_url:`https://downloads.example.invalid/download/${id}`};
      }
      if(action==='unpublish'){record.submission.status='unpublished';record.published.status='unpublished';}
      if(['remove','reject'].includes(action)){
        record.submission.status=action==='remove'?'removed':'rejected';record.submission.reason=body.reason;record.submission.contributor_email=null;record.submission.contributor_sub=null;
        for(const r of record.revisions)r.status='deleting';if(record.published)record.published.status=record.submission.status;
      }
    }
    record.submission.version++;record.audit.push({action,actor:'moderator@example.invalid',created_at:'2026-11-02T10:00:00Z'});return json(record);
  });
  await page.goto(origin);
  if(options.denySession||options.sessionNetworkFailures||options.coursesFailures){
    await page.locator('#session-recovery').waitFor({state:'visible'});
    await page.waitForFunction(()=>document.getElementById('detail-dialog').getAttribute('aria-busy')==='false');
  }else await page.getByText('1 record loaded.',{exact:true}).waitFor();
  return {page,context,calls,record:()=>record,guides:()=>guides,async close(){assert.deepEqual(errors,[]);await context.close();}};
}
async function open(s){await s.page.locator('.record button').click();await s.page.locator('#detail-dialog').waitFor({state:'visible'});}

test('portal saves private candidate, approves, unpublishes and permanently removes with distinct confirmations',async()=>{
  const s=await setup();const p=s.page;try{
    await open(s);assert.match(await p.locator('#contributor-info').innerText(),/synthetic@std.aum.edu.jo/);
    await p.locator('#meta-title').fill('Cleaned synthetic summary');await p.locator('#save-metadata').click();await p.getByText('Candidate metadata saved. Inspect and approve it before publication.',{exact:true}).waitFor();
    await p.locator('#replacement-file').setInputFiles({name:'replacement.png',mimeType:'image/png',buffer:image});await p.locator('#upload-replacement').click();await p.getByText('Replacement saved privately and selected as the candidate. Preview it before approval.',{exact:true}).waitFor();
    assert.equal(s.record().published,null);assert.equal(s.record().submission.candidate_revision_id,secondRevision);
    await p.locator('#review-check').check();await p.locator('#approve').click();await p.getByText('Selected candidate published. Anonymous downloads are enabled for this resource.',{exact:true}).waitFor();
    assert.equal(s.record().published.revision_id,secondRevision);
    await p.locator('#check-public').click();await p.getByText('Anonymous download is currently available.',{exact:true}).waitFor();
    await p.locator('#unpublish').click();assert.match(await p.locator('#decision-explanation').innerText(),/Files stay private for editing and later approval/);await p.locator('#decision-reason').fill('Fix missing page');await p.locator('#confirm-decision').click();await p.getByText('Public access revoked. The file is retained privately for re-review.',{exact:true}).waitFor();
    assert.equal(s.record().submission.status,'unpublished');assert.equal(s.record().revisions.length,2);
    await p.locator('#check-public').click();await p.getByText('Anonymous download is unavailable.',{exact:true}).waitFor();
    await p.locator('#remove').click();assert.match(await p.locator('#decision-explanation').innerText(),/Previously downloaded copies cannot be recalled/);await p.locator('#decision-reason').fill('Synthetic permanent removal');await p.locator('#confirm-decision').click();await p.getByText('Public access revoked. File cleanup is queued and will retry after failures.',{exact:true}).waitFor();
    assert.equal(s.record().submission.status,'removed');assert.equal(await p.locator('#approve').isVisible(),false);
    const writes=s.calls.filter(c=>c.method==='POST');assert.ok(writes.length>=5);assert.ok(writes.every(c=>c.headers['x-requested-with']==='root-admin'));
  }finally{await s.close();}
});

test('conflicting changes retain administrator metadata draft; submitted text renders inertly',async()=>{
  const title='<img src=x onerror=alert(1)> synthetic';const s=await setup({metadataFailures:1,title});try{
    await open(s);assert.equal(await s.page.locator('#detail-heading').innerText(),title);assert.equal(await s.page.locator('#detail-heading img').count(),0);
    await s.page.locator('#meta-title').fill('Unsaved administrator draft');await s.page.locator('#save-metadata').click();await s.page.getByText(/This record changed elsewhere/).waitFor();
    assert.equal(await s.page.locator('#meta-title').inputValue(),'Unsaved administrator draft');assert.equal(s.record().submission.title,title);
  }finally{await s.close();}
});

test('session denial fails closed and offers reauthentication without another password',async()=>{
  const s=await setup({denySession:true});try{
    assert.equal(await s.page.locator('#session-recovery').isVisible(),true);assert.equal(await s.page.locator('.record').count(),0);
    assert.equal(s.calls.some(c=>c.path.includes('/submissions')),false);assert.equal(await s.page.locator('#refresh').isDisabled(),true);
  }finally{await s.close();}
});

test('F-03 initial session or course-load failures recover full editing without a reload',async()=>{
  for(const options of [{denySession:true},{sessionNetworkFailures:1},{coursesFailures:1}]){
    const s=await setup(options);try{
      const p=s.page;assert.equal(await p.locator('.record').count(),0);
      options.denySession=false;
      await p.locator('#retry-session').click();await p.getByText('1 record loaded.',{exact:true}).waitFor();
      await open(s);
      assert.equal(await p.locator('#meta-course option').count(),1);
      assert.equal(await p.locator('#meta-course').inputValue(),course.id);
      await p.locator('#meta-title').fill('Saved after session recovery');await p.locator('#save-metadata').click();
      await p.getByText('Candidate metadata saved. Inspect and approve it before publication.',{exact:true}).waitFor();
      assert.equal(s.record().submission.course_id,course.id);
      assert.equal(s.record().submission.title,'Saved after session recovery');
    }finally{await s.close();}
  }
});

test('F-03 later reauthentication keeps course options and unsaved metadata/file/image drafts',async()=>{
  const options={mockAccess:true};const s=await setup(options);try{
    const p=s.page;await open(s);
    await p.getByRole('button',{name:'Edit image',exact:true}).click();await p.locator('#rotate-right').click();
    const dimensions=await p.locator('#image-dimensions').innerText();
    await p.evaluate(()=>document.getElementById('editor-dialog').close());
    await p.locator('#meta-title').fill('Unsaved draft across expiry');
    await p.locator('#replacement-file').setInputFiles({name:'retained.png',mimeType:'image/png',buffer:image});
    options.denySession=true;options.denyWrites=true;
    await p.locator('#save-metadata').click();await p.locator('#detail-dialog .session-recovery').waitFor({state:'visible'});
    assert.equal(await p.locator('#meta-title').inputValue(),'Unsaved draft across expiry');
    const popupPromise=s.context.waitForEvent('page',{timeout:10000});
    await p.locator('#detail-dialog').getByRole('link',{name:'Open sign-in in a new tab'}).click();
    const popup=await popupPromise;
    await popup.getByRole('link',{name:'Sign in again with Cloudflare Access'}).click();
    await popup.getByText('Mock Access sign-in complete').waitFor();
    assert.equal(await popup.evaluate(()=>window.opener),null);
    await popup.close();
    assert.equal(await p.locator('#save-metadata').isDisabled(),true);
    await p.locator('#detail-dialog .retry-session').click();await p.getByText('Session verified. Your draft is ready.',{exact:true}).waitFor();
    assert.equal(await p.locator('#meta-course option').count(),1);
    assert.equal(await p.locator('#meta-course').inputValue(),course.id);
    assert.equal(await p.locator('#meta-title').inputValue(),'Unsaved draft across expiry');
    assert.equal(await p.locator('#replacement-file').evaluate(e=>e.files[0].name),'retained.png');
    assert.equal(await p.locator('#image-dimensions').innerText(),dimensions);
    assert.equal(s.calls.filter(c=>c.path==='/admin/api/courses').length,1,'already initialized courses are not reloaded');
    assert.equal(s.calls.filter(c=>c.method==='POST').length,1,'reauthentication and session retry do not replay the denied write');
    await p.locator('#save-metadata').click();await p.getByText('Candidate metadata saved. Inspect and approve it before publication.',{exact:true}).waitFor();
    assert.equal(s.record().submission.title,'Unsaved draft across expiry');
    assert.equal(s.calls.filter(c=>c.method==='POST').length,2);
  }finally{await s.close();}
});

test('an expired confirmation keeps its reason and retries only on explicit resubmission',async()=>{
  const options={};const s=await setup(options);try{
    const p=s.page;await open(s);
    await p.locator('#reject').click();
    await p.locator('#decision-reason').fill('Synthetic decision reason');
    options.denySession=true;options.denyWrites=true;
    await p.locator('#confirm-decision').click();
    const dialog=p.locator('#decision-dialog');
    await dialog.getByText(/Your Access session is unavailable/).waitFor();
    assert.equal(await dialog.getByRole('link',{name:'Open sign-in in a new tab'}).getAttribute('target'),'_blank');
    assert.equal(await p.locator('#confirm-decision').isDisabled(),true);
    options.denySession=false;options.denyWrites=false;
    await dialog.getByRole('button',{name:'Retry session'}).click();
    await dialog.getByText('Session verified. Your draft is ready.',{exact:true}).waitFor();
    assert.equal(await p.locator('#decision-reason').inputValue(),'Synthetic decision reason');
    assert.equal(s.calls.filter(c=>c.method==='POST').length,1);

    // The write succeeds, then the separate queue read loses authorization.
    options.denyQueue=true;
    await p.locator('#confirm-decision').click();
    await dialog.waitFor({state:'hidden'});
    assert.equal(s.record().submission.reason,'Synthetic decision reason');
    options.denyQueue=false;
    await p.locator('#detail-dialog .retry-session').click();
    await p.locator('#detail-dialog').getByText('Session verified. Your draft is ready.',{exact:true}).waitFor();
    assert.equal(s.calls.filter(c=>c.method==='POST').length,2);
    assert.equal(s.record().audit.filter(entry=>entry.action==='reject').length,1);
  }finally{await s.close();}
});

test('raster export rotates, crops, adjusts and permanently replaces redacted pixels without original metadata',async()=>{
  const s=await setup();try{
    const result=await s.page.evaluate(async bytes=>{
      const {decodeRaster,renderRaster,exportPNG}=await import('/js/image-editor.mjs');
      const source=await decodeRaster(new Blob([new Uint8Array(bytes)],{type:'image/png'}));
      const canvas=document.createElement('canvas');
      renderRaster(source,canvas,{rotation:90,crop:{x:1,y:2,width:4,height:4},brightness:150,contrast:180,grayscale:true,scan:true,redactions:[{x:1,y:1,width:2,height:2}]});
      const blob=await exportPNG(canvas),exportBytes=new Uint8Array(await blob.arrayBuffer());
      const decoded=await createImageBitmap(blob),flat=document.createElement('canvas');flat.width=decoded.width;flat.height=decoded.height;const context=flat.getContext('2d');context.drawImage(decoded,0,0);const pixel=(x,y)=>[...context.getImageData(x,y,1,1).data];
      source.close();decoded.close();return {width:flat.width,height:flat.height,redacted:pixel(1,1),background:pixel(0,0),hasPrivateMetadata:new TextDecoder().decode(exportBytes).includes('private-student-number'),mime:blob.type};
    },[...image]);
    assert.deepEqual(result,{width:4,height:4,redacted:[0,0,0,255],background:[255,255,255,255],hasPrivateMetadata:false,mime:'image/png'});
    const overflow=await s.page.evaluate(async()=>{
      const {decodeRaster}=await import('/js/image-editor.mjs');const bytes=new Uint8Array(24);bytes.set([137,80,78,71,13,10,26,10]);bytes.set([73,72,68,82],12);const view=new DataView(bytes.buffer);view.setUint32(16,100000);view.setUint32(20,100000);try{await decodeRaster(new Blob([bytes],{type:'image/png'}));return '';}catch(e){return e.message;}
    });assert.match(overflow,/12 megapixels/);
  }finally{await s.close();}
});

test('image editing requires final inspection and uploads a fresh private PNG candidate; mobile controls fit',async()=>{
  const s=await setup({mobile:true});const p=s.page;try{
    await open(s);await p.getByRole('button',{name:'Edit image',exact:true}).click();await p.locator('#editor-dialog').waitFor({state:'visible'});
    assert.equal(await p.locator('#save-edited').isDisabled(),true);await p.locator('#rotate-right').click();
    await p.locator('#redact-x').fill('0');await p.locator('#redact-y').fill('0');await p.locator('#redact-width').fill('2');await p.locator('#redact-height').fill('2');await p.locator('#add-redaction').click();
    await p.locator('#editor-inspected').check();await p.locator('#save-edited').click();await p.locator('#editor-dialog').waitFor({state:'hidden'});
    assert.equal(s.record().submission.candidate_revision_id,secondRevision);assert.equal(s.record().published,null);
    const request=s.calls.find(c=>c.path.endsWith('/revisions'));assert.match(request.headers['content-type'],/^multipart\/form-data/);assert.ok(request.body.includes('cleaned-resource.png'));
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    assert.equal(await p.locator('dialog[open]').evaluateAll(ds=>ds.some(d=>d.scrollWidth>d.clientWidth+1)),false);
  }finally{await s.close();}
});

test('desktop and mobile moderation controls pass automated accessibility checks',async()=>{
  for(const mobile of [false,true]){
    const s=await setup({mobile});const p=s.page;try{
      await p.evaluate(axeSource);
      for(const surface of ['queue','detail','editor']){
        if(surface==='detail')await open(s);
        if(surface==='editor'){await p.getByRole('button',{name:'Edit image',exact:true}).click();await p.locator('#editor-dialog').waitFor({state:'visible'});}
        const result=await p.evaluate(()=>window.axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa','wcag22aa']}}));
        assert.deepEqual(result.violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)})),[],`${mobile?'mobile':'desktop'} ${surface}`);
      }
      if(process.env.ADMIN_SCREENSHOTS==='1'){
        await p.locator('#close-editor').click();
        await p.locator('#detail-dialog').evaluate(dialog=>{dialog.scrollTop=0;});
        await p.screenshot({path:mobile?'/tmp/root-admin-mobile.png':'/tmp/root-admin-desktop.png',fullPage:true});
      }
    }finally{await s.close();}
  }
});


test('operator provenance is visible privately and public credit stays disabled across metadata edits',async()=>{
  const s=await setup({operatorImport:true});try{
    await open(s);const p=s.page;
    assert.match(await p.locator('#contributor-info').innerText(),/Operator import.*operator@example.invalid/s);
    assert.match(await p.locator('#contributor-info').innerText(),/permission-based/);
    assert.equal(await p.locator('#meta-credit').isDisabled(),true);
    await p.locator('#meta-title').fill('Reviewed operator fixture');await p.locator('#save-metadata').click();
    await p.getByText('Candidate metadata saved. Inspect and approve it before publication.',{exact:true}).waitFor();
    assert.equal(s.record().submission.contributor,null);assert.equal(await p.locator('#meta-credit').isDisabled(),true);
  }finally{await s.close();}
});

test('analytics shows historical and current counts, sorts resources and filters on mobile',async()=>{
  const published={id,title:'Published fixture',course_id:course.id,type:'Summary',status:'published',download_count:2};
  const removed={id:secondRevision,title:'Removed material',course_id:course.id,type:'Notes',status:'removed',download_count:4};
  const courseStats={course_id:course.id,download_count:6,published_download_count:2};
  const s=await setup({mobile:true,analytics:{
    counter_baseline_at:'2026-11-25T09:15:00.000Z',
    overview:{total_downloads:6,published_resources:1,downloaded_published_resources:1,top_course:courseStats,top_resource:removed},
    resources:[published,removed],courses:[courseStats],
  }});
  const p=s.page;
  try {
    assert.equal(s.calls.filter(call=>call.path==='/admin/api/analytics').length,0);
    await p.getByRole('button',{name:'Analytics',exact:true}).click();
    await p.getByText('Download statistics loaded.',{exact:true}).waitFor();
    assert.equal(await p.locator('#queue-view').isVisible(),false);
    assert.match(await p.locator('#analytics-baseline').innerText(),/Counters initialized/);
    assert.match(await p.locator('#analytics-overview').innerText(),/Most downloaded resource · historical\nRemoved material \(4\)/);
    assert.deepEqual(await p.locator('#analytics-resources tr td:first-child').allTextContents(),['Removed material','Published fixture']);
    assert.deepEqual(await p.locator('#analytics-courses td').allTextContents(),[`${course.id} · ${course.name}`,'6','2','0']);
    assert.equal(await p.getByRole('columnheader',{name:'Downloads',exact:true}).getAttribute('aria-sort'),'descending');

    await p.getByRole('button',{name:'Downloads',exact:true}).click();
    assert.deepEqual(await p.locator('#analytics-resources tr td:first-child').allTextContents(),['Published fixture','Removed material']);
    await p.getByRole('searchbox',{name:'Search resources'}).fill('notes');
    assert.deepEqual(await p.locator('#analytics-resources tr td:first-child').allTextContents(),['Removed material']);
    await p.getByRole('button',{name:'Refresh statistics'}).click();
    await p.getByText('Download statistics loaded.',{exact:true}).waitFor();
    assert.equal(s.calls.filter(call=>call.path==='/admin/api/analytics').length,2);
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),390);
    await p.getByRole('button',{name:'Pending & re-review'}).click();
    await p.getByText('1 record loaded.',{exact:true}).waitFor();
    assert.equal(await p.locator('#analytics-view').isVisible(),false);
  } finally {await s.close();}
});

test('analytics displays study guide views, em-dash for regular resources, and sorts cleanly on mobile',async()=>{
  const guide={id:'99999999-9999-4999-8999-999999999999',title:'Midterm Study Guide',course_id:course.id,type:'Study Guide',status:'published',view_count:14,download_count:2};
  const regular={id,title:'Summary fixture',course_id:course.id,type:'Summary',status:'published',view_count:null,download_count:5};
  const courseStats={course_id:course.id,download_count:7,published_download_count:7,guide_view_count:14};
  const s=await setup({mobile:true,analytics:{
    counter_baseline_at:'2026-11-25T09:15:00.000Z',
    overview:{total_downloads:7,total_guide_views:14,published_resources:2,published_study_guides:1,downloaded_published_resources:2,top_course:courseStats,top_resource:regular},
    resources:[regular,guide],courses:[courseStats],
  }});
  const p=s.page;
  try {
    await p.getByRole('button',{name:'Analytics',exact:true}).click();
    await p.getByText('Download statistics loaded.',{exact:true}).waitFor();
    assert.match(await p.locator('#analytics-overview').innerText(),/Total study guide views\n14/);
    assert.deepEqual(await p.locator('#analytics-resources tr td:first-child').allTextContents(),['Summary fixture','Midterm Study Guide']);
    const cells=await p.locator('#analytics-resources tr').nth(0).locator('td').allTextContents();
    assert.deepEqual([cells[2],cells[3],cells[4]],['Summary','—','5']);
    await p.getByRole('button',{name:'Views',exact:true}).click();
    assert.equal(await p.getByRole('columnheader',{name:'Views',exact:true}).getAttribute('aria-sort'),'descending');
    assert.deepEqual(await p.locator('#analytics-resources tr td:first-child').allTextContents(),['Midterm Study Guide','Summary fixture']);
    assert.deepEqual(await p.locator('#analytics-courses td').allTextContents(),[`${course.id} · ${course.name}`,'7','7','14']);
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),390);
  } finally {await s.close();}
});

const guideId1='55555555-5555-4555-8555-555555555551';
const guideId2='55555555-5555-4555-8555-555555555552';
const guideRev1='66666666-6666-4666-8666-666666666661';
const guideRev2='66666666-6666-4666-8666-666666666662';
const guideRev3='66666666-6666-4666-8666-666666666663';
const safeGuideHtml=`<!doctype html><html lang="en"><head><title>Safe Guide</title></head><body><h1>Midterm Review</h1><a data-guide-home href="#top">Home</a><a data-export-pdf href="#pdf">PDF</a><script>window.__guideScriptLoaded=true;</script></body></html>`;

function guideSeed(overrides={}){
  return {
    guide:{
      id:guideId1, slug:'data-security-midterm', course_id:course.id, title:'Data Security Midterm Guide',
      scope:'Weeks 1–6', semester:'Fall 2026', version:'v1', status:'published', record_version:2,
      current_revision_id:guideRev1, published_revision_id:guideRev1, view_count:12, download_count:4,
      created_at:'2026-12-01T10:00:00Z', published_at:'2026-12-01T10:30:00Z', updated_at:'2026-12-01T10:30:00Z',
      published_by:'moderator@example.invalid', reason:null, ...overrides,
    },
    revisions:[{
      id:guideRev1, version_label:'v1', html_size:Buffer.byteLength(safeGuideHtml), html_sha256:'a'.repeat(64),
      script_sha256:'B'.repeat(43)+'=', pdf_size:128, pdf_sha256:'b'.repeat(64), status:'ready',
      created_at:'2026-12-01T10:00:00Z', created_by:'moderator@example.invalid', delete_attempts:0, last_delete_error:null,
    }],
    audit:[
      {action:'guide_published', actor:'moderator@example.invalid', created_at:'2026-12-01T10:30:00Z', reason:null},
      {action:'guide_uploaded', actor:'moderator@example.invalid', created_at:'2026-12-01T10:00:00Z', reason:null},
    ],
  };
}

test('study guides tab lists, searches, filters by status, shows Unpublished draft ready only when appropriate, and opens detail',async()=>{
  const draftEntry=guideSeed({id:guideId1, slug:'draft-only-guide', title:'Initial Draft Guide', status:'draft', published_revision_id:null, current_revision_id:guideRev1});
  const stagedEntry={
    ...guideSeed({id:guideId2, slug:'staged-published-guide', title:'Published With Draft', status:'published', published_revision_id:guideRev2, current_revision_id:guideRev3}),
    revisions:[
      {...guideSeed().revisions[0], id:guideRev2, version_label:'v1'},
      {...guideSeed().revisions[0], id:guideRev3, version_label:'v2'},
    ],
  };
  const s=await setup({guides:[draftEntry, stagedEntry], guideHtml:{[guideRev1]:safeGuideHtml, [guideRev2]:safeGuideHtml, [guideRev3]:safeGuideHtml}});
  const p=s.page;
  try{
    await p.getByRole('button',{name:'Study guides',exact:true}).click();
    await p.getByText('2 study guides loaded.',{exact:true}).waitFor();

    const cards=p.locator('#guides-list .record');
    assert.equal(await cards.count(),2);
    assert.equal(await cards.nth(0).locator('.badge-draft-ready').count(),0);
    assert.equal(await cards.nth(1).locator('.badge-draft-ready').textContent(),'Unpublished draft ready');

    await p.locator('#guides-status-filter').selectOption('draft');
    await p.getByText('1 study guide loaded.',{exact:true}).waitFor();
    assert.equal(await cards.first().locator('button').textContent(),'Initial Draft Guide');

    await p.locator('#guides-status-filter').selectOption('');
    await p.locator('#guides-search').fill('staged-published-guide');
    await p.locator('#search-guides').click();
    await p.getByText('1 study guide loaded.',{exact:true}).waitFor();
    await cards.first().locator('button').click();

    await p.locator('#guide-dialog').waitFor({state:'visible'});
    assert.match(await p.locator('#guide-reference').innerText(),/Slug staged-published-guide · Record v2/);
    assert.equal(await p.locator('#guide-revisions .file-row').count(),2);
    assert.equal(await p.locator('#guide-public-reader-link').getAttribute('href'),'https://archive.example.invalid/guides/staged-published-guide');
    assert.equal(await p.locator('#guide-public-pdf-link').getAttribute('href'),`https://downloads.example.invalid/download/${guideId2}`);
    assert.equal(await p.locator('#guide-audit-list li').count(),2);
  }finally{await s.close();}
});

test('creating a new study guide runs pre-save client validation and blocks invalid HTML/PDF/slug before POST',async()=>{
  const s=await setup();const p=s.page;
  try{
    await p.getByRole('button',{name:'Study guides',exact:true}).click();
    await p.locator('#guides-list').getByText('No matching study guides.',{exact:true}).waitFor();
    await p.locator('#new-guide-button').click();
    await p.locator('#create-guide-dialog').waitFor({state:'visible'});

    await p.locator('#create-guide-slug').fill('Bad_Slug');
    await p.locator('#create-guide-title').fill('Invalid Draft');
    await p.locator('#create-guide-html').setInputFiles({name:'bad.html',mimeType:'text/html',buffer:Buffer.from('<!doctype html><div onclick="alert(1)">bad</div>')});
    await p.locator('#create-guide-pdf').setInputFiles({name:'bad.pdf',mimeType:'application/pdf',buffer:Buffer.from('not-pdf')});
    await p.locator('#create-validation-summary').waitFor({state:'visible'});
    assert.match(await p.locator('#create-validation-summary').innerText(),/Pre-save validation failed/);

    await p.locator('#submit-create-guide').click();
    await p.getByText(/Fix the study guide validation errors/).waitFor();
    assert.equal(s.calls.some(c=>c.path==='/admin/api/study-guides'&&c.method==='POST'),false);

    await p.locator('#create-guide-slug').fill('dsa-midterm-guide');
    await p.locator('#create-guide-title').fill('DSA Midterm Study Guide');
    await p.locator('#create-guide-scope').fill('Weeks 1–6');
    await p.locator('#create-guide-html').setInputFiles({name:'guide.html',mimeType:'text/html',buffer:Buffer.from(safeGuideHtml)});
    await p.locator('#create-guide-pdf').setInputFiles({name:'guide.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7\n%ok')});
    await p.getByText(/Pre-save validation passed/).waitFor();
    assert.match(await p.locator('#create-validation-summary').innerText(),/Inert DOM check: title "Safe Guide" · 1 heading/);
    assert.match(await p.locator('#create-validation-summary').innerText(),/data-export-pdf, data-guide-home/);

    await p.locator('#submit-create-guide').click();
    await p.locator('#create-guide-dialog').waitFor({state:'hidden'});
    await p.locator('#guide-dialog').waitFor({state:'visible'});
    assert.equal(await p.locator('#guide-heading').innerText(),'DSA Midterm Study Guide');
    assert.equal(s.calls.filter(c=>c.path==='/admin/api/study-guides'&&c.method==='POST').length,1);
    assert.equal(s.calls.find(c=>c.path==='/admin/api/study-guides'&&c.method==='POST').headers['x-requested-with'],'root-admin');
  }finally{await s.close();}
});

test('editing study guide metadata handles 409 conflict while retaining unsaved input, then saves cleanly',async()=>{
  const s=await setup({guides:[guideSeed()], guideMetadataFailures:1, guideHtml:{[guideRev1]:safeGuideHtml}});
  const p=s.page;
  try{
    await p.getByRole('button',{name:'Study guides',exact:true}).click();
    await p.locator('#guides-list .record button').click();
    await p.locator('#guide-dialog').waitFor({state:'visible'});
    assert.equal(await p.locator('#guide-live-meta-note').isVisible(),true);

    await p.locator('#guide-meta-title').fill('Retained Metadata Title');
    await p.locator('#guide-meta-scope').fill('Weeks 1–9');
    await p.locator('#save-guide-metadata').click();
    await p.getByText(/This record changed elsewhere/).waitFor();
    assert.equal(await p.locator('#guide-meta-title').inputValue(),'Retained Metadata Title');
    assert.equal(await p.locator('#guide-meta-scope').inputValue(),'Weeks 1–9');

    await p.locator('#save-guide-metadata').click();
    await p.getByText('Metadata saved and live catalog updated immediately.',{exact:true}).waitFor();
    assert.equal(await p.locator('#guide-heading').innerText(),'Retained Metadata Title');
    assert.equal(s.guides().get(guideId1).guide.record_version,3);
  }finally{await s.close();}
});

test('source editor validates HTML live, exports raw source, saves HTML-only candidate revision, publishes, and checks public PDF',async()=>{
  const s=await setup({guides:[guideSeed()], guideHtml:{[guideRev1]:safeGuideHtml}});
  const p=s.page;
  try{
    await p.getByRole('button',{name:'Study guides',exact:true}).click();
    await p.locator('#guides-list .record button').click();
    await p.locator('#guide-dialog').waitFor({state:'visible'});

    await p.locator('#toggle-guide-editor').click();
    await p.locator('#guide-editor-panel').waitFor({state:'visible'});
    assert.equal(await p.locator('#guide-html-source').inputValue(),safeGuideHtml);

    await p.locator('#guide-html-source').fill('<!doctype html><button onclick="alert(1)">Bad</button>');
    await p.getByText(/inline event handler/).waitFor();

    await p.locator('#guide-html-source').fill('<!doctype html><img src="https://evil.invalid/pic.png">');
    await p.getByText(/must not load external subresources/).waitFor();

    const editedHtml='<!doctype html><html lang="en"><head><title>Edited Guide</title></head><body><h1>Updated</h1><a data-export-pdf href="#pdf">PDF</a><script>console.log("v2");</script></body></html>';
    await p.locator('#guide-html-source').fill(editedHtml);
    await p.locator('#validate-guide-html').click();
    await p.getByText('HTML validation passed.',{exact:true}).waitFor();
    assert.equal(await p.locator('#guide-carry-forward-note').isVisible(),true);

    const dlPromise=p.waitForEvent('download');
    await p.locator('#download-guide-html-source').click();
    const download=await dlPromise;
    assert.equal(download.suggestedFilename(),'data-security-midterm-edited.html');

    await p.locator('#guide-rev-version').fill('v2');
    await p.locator('#save-guide-revision').click();
    await p.getByText('Candidate revision saved privately. Review and publish when ready.',{exact:true}).waitFor();
    assert.equal(s.guides().get(guideId1).revisions.length,2);

    await p.locator('#guide-review-check').check();
    await p.locator('#publish-guide').click();
    await p.getByText('Candidate revision published. Public guide reader and PDF download are live.',{exact:true}).waitFor();
    assert.equal(s.guides().get(guideId1).guide.version,'v2');

    await p.locator('#check-guide-pdf').click();
    await p.getByText('Anonymous PDF download is currently available.',{exact:true}).waitFor();
  }finally{await s.close();}
});

test('Access 401 expiry preserves unsaved HTML source editor and metadata drafts across retry-session recovery',async()=>{
  const options={guides:[guideSeed()], guideHtml:{[guideRev1]:safeGuideHtml}, mockAccess:true};
  const s=await setup(options);const p=s.page;
  try{
    await p.getByRole('button',{name:'Study guides',exact:true}).click();
    await p.locator('#guides-list .record button').click();
    await p.locator('#guide-dialog').waitFor({state:'visible'});

    await p.locator('#guide-meta-title').fill('Unsaved Guide Metadata');
    await p.locator('#toggle-guide-editor').click();
    await p.locator('#guide-editor-panel').waitFor({state:'visible'});
    const draftHtml='<!doctype html><html lang="en"><head><title>Draft</title></head><body><h1>Unsaved HTML Draft</h1></body></html>';
    await p.locator('#guide-html-source').fill(draftHtml);

    options.denySession=true;options.denyWrites=true;
    await p.locator('#save-guide-metadata').click();
    await p.locator('#guide-dialog .session-recovery').waitFor({state:'visible'});
    assert.equal(await p.locator('#guide-meta-title').inputValue(),'Unsaved Guide Metadata');
    assert.equal(await p.locator('#guide-html-source').inputValue(),draftHtml);

    options.denySession=false;options.denyWrites=false;
    const writesBeforeRetry=s.calls.filter(c=>c.method==='POST').length;
    await p.locator('#guide-dialog .retry-session').click();
    await p.locator('#guide-dialog').getByText('Session verified. Your draft is ready.',{exact:true}).waitFor();
    assert.equal(s.calls.filter(c=>c.method==='POST').length,writesBeforeRetry);
    assert.equal(await p.locator('#guide-meta-title').inputValue(),'Unsaved Guide Metadata');
    assert.equal(await p.locator('#guide-html-source').inputValue(),draftHtml);

    await p.locator('#save-guide-metadata').click();
    await p.getByText('Metadata saved and live catalog updated immediately.',{exact:true}).waitFor();
    await p.locator('#save-guide-revision').click();
    await p.getByText('Candidate revision saved privately. Review and publish when ready.',{exact:true}).waitFor();
    assert.equal(s.guides().get(guideId1).guide.title,'Unsaved Guide Metadata');
    assert.equal(s.guides().get(guideId1).revisions.length,2);
  }finally{await s.close();}
});

test('unpublishing and permanently removing a study guide require distinct reasons and lock controls when removed',async()=>{
  const s=await setup({guides:[guideSeed()], guideHtml:{[guideRev1]:safeGuideHtml}});
  const p=s.page;
  try{
    await p.getByRole('button',{name:'Study guides',exact:true}).click();
    await p.locator('#guides-list .record button').click();
    await p.locator('#guide-dialog').waitFor({state:'visible'});

    await p.locator('#unpublish-guide').click();
    await p.locator('#decision-dialog').waitFor({state:'visible'});
    assert.match(await p.locator('#decision-explanation').innerText(),/Private revisions stay intact/);
    await p.locator('#decision-reason').fill('Editorial review');
    await p.locator('#confirm-decision').click();
    await p.locator('#decision-dialog').waitFor({state:'hidden'});
    await p.getByText('Public access revoked. Study guide revisions remain private.',{exact:true}).waitFor();
    assert.equal(s.guides().get(guideId1).guide.status,'unpublished');

    await p.locator('#remove-guide').click();
    await p.locator('#decision-dialog').waitFor({state:'visible'});
    assert.match(await p.locator('#decision-explanation').innerText(),/queued for permanent deletion and cannot be restored/);
    await p.locator('#decision-reason').fill('Superseded permanently');
    await p.locator('#confirm-decision').click();
    await p.locator('#decision-dialog').waitFor({state:'hidden'});
    await p.getByText('Public access revoked. Study guide files are queued for permanent deletion.',{exact:true}).waitFor();

    assert.equal(s.guides().get(guideId1).guide.status,'removed');
    assert.equal(await p.locator('#guide-state').textContent(),'Permanently removed');
    assert.equal(await p.locator('#guide-meta-title').isDisabled(),true);
    assert.equal(await p.locator('#save-guide-metadata').isDisabled(),true);
    assert.equal(await p.locator('#guide-revision-form').isVisible(),false);
    assert.equal(await p.locator('#publish-guide').isVisible(),false);
    assert.equal(await p.locator('#unpublish-guide').isVisible(),false);
    assert.equal(await p.locator('#remove-guide').isVisible(),false);
  }finally{await s.close();}
});

test('desktop and mobile study guide views pass axe-core, >=44px touch target bounds, overflow, and XSS inertness checks',async()=>{
  const xssTitle='<img src=x onerror="window.__xss=1"> Study Guide';
  const xssHtml='<!doctype html><html lang="en"><head><title><img src=x onerror="window.__xss=2"></title></head><body><h1>Heading</h1><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" onerror="window.__xss=3"><script>window.__xss=4;</script></body></html>';
  for(const mobile of [false,true]){
    const staged=guideSeed({title:xssTitle, status:'published', published_revision_id:guideRev1, current_revision_id:guideRev2});
    staged.revisions.push({...staged.revisions[0], id:guideRev2, version_label:'v2'});
    const s=await setup({mobile, guides:[staged], guideHtml:{[guideRev1]:xssHtml, [guideRev2]:xssHtml}});
    const p=s.page;
    try{
      await p.evaluate(axeSource);
      await p.getByRole('button',{name:'Study guides',exact:true}).click();
      await p.getByText('1 study guide loaded.',{exact:true}).waitFor();
      assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);

      const checkTouchTargets=async(selector)=>{
        const loc=p.locator(`${selector} button, ${selector} a[href], ${selector} select, ${selector} textarea, ${selector} input:not([type="checkbox"]), ${selector} label.check`);
        const count=await loc.count();
        assert.ok(count>0,`Expected interactive targets inside ${selector}`);
        for(let i=0;i<count;i++){
          const item=loc.nth(i);
          if(!(await item.isVisible())) continue;
          const box=await item.boundingBox();
          assert.ok(box && box.height>=44 && box.width>=44,`${mobile?'mobile':'desktop'} ${selector} control #${i} below 44px: ${JSON.stringify(box)}`);
        }
      };

      const checkAxe=async(label)=>{
        const result=await p.evaluate(()=>window.axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa','wcag22aa']}}));
        assert.deepEqual(result.violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)})),[],`${mobile?'mobile':'desktop'} ${label}`);
      };

      await checkAxe('guides-view');
      await checkTouchTargets('#guides-view');

      await p.locator('#new-guide-button').click();
      await p.locator('#create-guide-dialog').waitFor({state:'visible'});
      await p.locator('#create-guide-html').setInputFiles({name:'xss.html',mimeType:'text/html',buffer:Buffer.from(xssHtml)});
      await p.locator('#create-validation-summary').waitFor({state:'visible'});
      assert.equal(await p.locator('#create-guide-dialog').evaluate(d=>d.scrollWidth>d.clientWidth+1),false);
      await checkAxe('create-guide-dialog');
      await checkTouchTargets('#create-guide-dialog');
      await p.locator('#close-create-guide').click();

      await p.locator('#guides-list .record button').click();
      await p.locator('#guide-dialog').waitFor({state:'visible'});
      assert.equal(await p.locator('#guide-heading').innerText(),xssTitle);
      assert.equal(await p.locator('#guide-heading img').count(),0);
      await p.locator('#toggle-guide-editor').click();
      await p.locator('#guide-editor-panel').waitFor({state:'visible'});
      assert.equal(await p.locator('#guide-html-source').inputValue(),xssHtml);
      assert.equal(await p.locator('#guide-dialog').evaluate(d=>d.scrollWidth>d.clientWidth+1),false);
      await checkAxe('guide-dialog');
      await checkTouchTargets('#guide-dialog');

      assert.equal(await p.evaluate(()=>window.__xss),undefined);
    }finally{await s.close();}
  }
});
