// Jamie's browser kit. Any client that can run JavaScript in the page (Claude in Chrome's
// javascript tool, Playwright, a bookmarklet) pastes KIT once per page load, then calls:
//   __jamie.scan()                 -> compact list of every field: [{i,label,type,options,required,max}]
//   __jamie.fill({i: value, ...})  -> fills text, selects, radios, checkboxes in one call
//   __jamie.attach(url, name, i?)  -> downloads the resume link and attaches it to the file input
//   __jamie.tracker()              -> LinkedIn Jobs tracker cards: [{id, text}]
//   await __jamie.run({i: value}, resumeUrl, filename)
//                                  -> attach + fill in one call; returns only counts, failures,
//                                     required fields still empty and visible form errors
//   __jamie.confirmed()            -> after Submit: {confirmed, text, errors} read from page text,
//                                     so no confirmation screenshot is needed
//   __jamie.errors()               -> visible alerts and invalid fields
// One scan is ~300-800 tokens; reading the same form with screenshots or the accessibility
// tree is 5,000-20,000. The kit never clicks Submit.
export const KIT = String.raw`(()=>{if(window.__jamie)return'kit ready';const J=window.__jamie={f:{}};
const T=e=>((e&&(e.innerText||e.textContent))||'').replace(/\s+/g,' ').trim();
const V=e=>e.type==='file'||!!(e.offsetParent||e.getClientRects().length);
const byId=i=>document.getElementById(i);
function own(e){if(e.id){const l=document.querySelector('label[for="'+CSS.escape(e.id)+'"]');if(l)return T(l)}
const a=e.getAttribute('aria-labelledby');if(a)return a.split(/\s+/).map(x=>T(byId(x))).join(' ');
if(e.getAttribute('aria-label'))return e.getAttribute('aria-label');const l=e.closest('label');return l?T(l):''}
function near(e){let p=e.parentElement;for(let k=0;k<5&&p;k++,p=p.parentElement){const c=p.querySelector('legend,label,[class*=label],[class*=question],[class*=title]');if(c&&!c.contains(e)&&T(c))return T(c)}return''}
function q(e){const g=e.closest('fieldset,[role=radiogroup],[role=group]');if(g){const lg=g.querySelector('legend');if(lg&&T(lg))return T(lg);const a=g.getAttribute('aria-labelledby');if(a)return T(byId(a));if(g.getAttribute('aria-label'))return g.getAttribute('aria-label')}return near(g||e.parentElement||e)}
J.scan=()=>{J.f={};const out=[],G={};let i=0;
document.querySelectorAll('input,select,textarea').forEach(e=>{const t=(e.type||e.tagName).toLowerCase();
if(/^(hidden|submit|button|image|reset|search)$/.test(t)||!V(e)||e.disabled)return;
if(t==='radio'||t==='checkbox'){const g=e.closest('fieldset,[role=radiogroup],[role=group]');const key=t+'|'+(e.name||'')+'|'+(g?q(e):'');
const single=t==='checkbox'&&!e.name&&!g;if(!single&&G[key]){G[key].els.push(e);G[key].o.options.push(own(e).slice(0,80));return}
const o={i:i,label:(single?own(e):q(e)||own(e)).slice(0,220),type:single?'checkbox':t==='radio'?'radio':'checkboxes'};if(!single)o.options=[own(e).slice(0,80)];
if(e.required)o.required=true;out.push(o);G[key]={o:o,els:[e]};J.f[i++]=G[key].els;return}
const o={i:i,label:(own(e)||near(e)||e.placeholder||e.name||'').slice(0,220),type:t==='select-one'||t==='select-multiple'?'select':t};
if(e.tagName==='SELECT')o.options=[...e.options].map(x=>T(x)).filter(x=>x&&!/^select/i.test(x)).slice(0,60);
if(e.getAttribute('role')==='combobox'||e.getAttribute('aria-autocomplete'))o.type='combobox';
if(e.required||e.getAttribute('aria-required')==='true')o.required=true;if(e.maxLength>0)o.max=e.maxLength;
if(e.value&&t!=='file'&&!(e.tagName==='SELECT'&&e.selectedIndex<1))o.has=e.value.slice(0,40);out.push(o);J.f[i++]=[e]});
return JSON.stringify(out)};
function setV(e,v){const d=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value');d&&d.set?d.set.call(e,v):(e.value=v);
['input','change','blur'].forEach(n=>e.dispatchEvent(new Event(n,{bubbles:true})))}
const m=(a,b)=>{a=String(a).toLowerCase().trim();b=String(b).toLowerCase().trim();return a===b||a.startsWith(b)||b.startsWith(a)};
J.fill=vals=>{const ok=[],bad=[];for(const k in vals){const els=J.f[k],v=vals[k];if(!els){bad.push([k,'no field']);continue}const e=els[0];
try{if(e.type==='radio'){const r=els.find(x=>m(own(x),v));if(!r)throw'no option '+v;r.click();ok.push(+k)}
else if(e.type==='checkbox'){const want=Array.isArray(v)?v:[v];if(els.length===1&&typeof v==='boolean'){if(e.checked!==v)e.click()}
else els.forEach(x=>{const on=want.some(w=>m(own(x),w));if(x.checked!==on)x.click()});ok.push(+k)}
else if(e.tagName==='SELECT'){const o=[...e.options].find(x=>m(T(x),v)||x.value===v);if(!o)throw'no option '+v;setV(e,o.value);ok.push(+k)}
else if(e.type==='file')throw'use attach';
else if(e.getAttribute('role')==='combobox')throw'combobox: type and pick the option by hand';
else{setV(e,String(v));ok.push(+k)}}catch(x){bad.push([k,String(x)])}}return JSON.stringify({ok:ok,failed:bad})};
J.attach=async(url,name,i)=>{let e=i!=null&&J.f[i]?J.f[i][0]:null;if(!e){const fs=[...document.querySelectorAll('input[type=file]')];e=fs.find(x=>/resume|cv/i.test(own(x)+near(x)+x.name+x.id))||fs[0]}
if(!e)return'no file input';const r=await fetch(url).catch(()=>null);if(!r||!r.ok)return'download blocked: upload the file another way';
const b=await r.blob();const dt=new DataTransfer();dt.items.add(new File([b],name,{type:'application/pdf'}));e.files=dt.files;
['input','change'].forEach(n=>e.dispatchEvent(new Event(n,{bubbles:true})));return'attached '+name+' ('+b.size+' bytes)'};
J.errors=()=>{const seen={},out=[];document.querySelectorAll('[role=alert],[aria-live=assertive],[aria-invalid=true]').forEach(e=>{if(!V(e))return;
const t=(/^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName)?'invalid: '+(own(e)||near(e)||e.name):T(e)).slice(0,120);if(t&&!seen[t]){seen[t]=1;out.push(t)}});return out.slice(0,6)};
J.run=async(vals,url,name)=>{if(!Object.keys(J.f).length)return JSON.stringify({error:'call __jamie.scan() first'});const out={};
if(url){try{out.attached=await J.attach(url,name)}catch(x){out.attached='attach failed: '+x+'; upload the file another way'}}const r=JSON.parse(J.fill(vals||{}));out.ok=r.ok.length;if(r.failed.length)out.failed=r.failed;
const miss=[];for(const k in J.f){const els=J.f[k],e=els[0];if(!els.some(x=>x.required||x.getAttribute('aria-required')==='true'))continue;
const empty=e.type==='radio'||e.type==='checkbox'?!els.some(x=>x.checked):e.type==='file'?!(e.files&&e.files.length):!e.value;if(empty)miss.push(+k)}
if(miss.length)out.missing_required=miss;const er=J.errors();if(er.length)out.errors=er;return JSON.stringify(out)};
J.confirmed=()=>{const t=T(document.body).slice(0,30000);
const m=t.match(/thank(s| you)[^.!]{0,80}(appl|submi|interest)[^.!]{0,60}|application (has been |was )?(received|submitted|sent|complete)[^.!]{0,60}|we('ve| have) received your application|successfully (applied|submitted)[^.!]{0,40}|your application (is|has been) (in|on its way|complete)/i);
return JSON.stringify({confirmed:!!m,text:m?m[0].slice(0,160):'',errors:J.errors()})};
J.tracker=()=>{const seen={},out=[];document.querySelectorAll('a[href*="/jobs/view/"]').forEach(a=>{const id=(a.href.match(/jobs\/view\/(?:[^/]*-)?(\d+)/)||[])[1];if(!id||seen[id])return;seen[id]=1;
const card=a.closest('li,[data-job-id],div[class*=card]')||a;out.push({id:id,text:T(card).slice(0,160)})});return JSON.stringify(out)};
return'kit ready'})()`;
