#!/usr/bin/env node
// Local Android WebView test helper; not bundled into the application.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
const adb = (args) => execFileSync(process.env.ADB || '/Users/ferreira/Library/Android/sdk/platform-tools/adb', args, {encoding:'utf8',timeout:15000});
const pid = adb(['shell','pidof','ru.kartoshka.vpn']).trim().split(' ')[0];
adb(['forward','tcp:9223',`localabstract:webview_devtools_remote_${pid}`]);
const targets=await (await fetch('http://127.0.0.1:9223/json/list')).json();
const page=targets.find(t=>t.type==='page');
if (!page) throw Error('No Android WebView page');
const ws=new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true}); ws.addEventListener('error',reject,{once:true});});
let seq=0; const pending=new Map();
ws.addEventListener('message', e=>{const m=JSON.parse(e.data);if(!pending.has(m.id))return; const p=pending.get(m.id);pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);});
const send=(method,params)=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>reject(Error(`CDP timeout ${method}`)),20000);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));});
try {
 const expression=process.argv[2]==='--file'?readFileSync(process.argv[3],'utf8'):process.argv[2]||'document.body.innerText';
 const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
 if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);
 console.log(JSON.stringify(r.result?.value,null,2));
} finally {ws.close();adb(['forward','--remove','tcp:9223']);}
