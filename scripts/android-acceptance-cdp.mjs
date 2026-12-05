#!/usr/bin/env node
// Local test runner. Requires running debug APK, imported subscription, probe APK.
// Never embeds or prints provider credentials. Does not ship with the client.
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const out=resolve(process.argv[2]||'/tmp/kpv-acceptance');mkdirSync(out,{recursive:true});
const ADB=process.env.ADB||'/Users/ferreira/Library/Android/sdk/platform-tools/adb';
const adb=args=>execFileSync(ADB,args,{encoding:'utf8',timeout:20000});
const ev=expression=>{const text=execFileSync(process.execPath,['scripts/android-debug-cdp.mjs',expression],{cwd:root,encoding:'utf8',timeout:25000}).trim();return text==='undefined'?undefined:JSON.parse(text);};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const home=()=>ev('document.querySelector("[data-nav=home]").click()');
const toggle=()=>ev('document.querySelector(".connect-button[data-action=toggle]").click()');
const status=()=>ev('({status:document.querySelector(".status-label")?.innerText,button:document.querySelector(".connect-button")?.innerText,error:document.querySelector(".error-box")?.innerText})');
const shot=name=>writeFileSync(resolve(out,name),execFileSync(ADB,['exec-out','screencap','-p']));
const results=[];let probeCount=0;
function pass(test,data={}){results.push({test,pass:true,...data});console.log('PASS',test,JSON.stringify(data));writeFileSync(resolve(out,'acceptance.json'),JSON.stringify(results,null,2));}
async function waitFor(expected,budget=18000){const start=Date.now();while(Date.now()-start<budget){const v=status();if(v.status===expected||(expected==='Ошибка'&&v.status==='Ошибка подключения'))return {value:v,ms:Date.now()-start};await sleep(300);}throw Error('Timed out waiting for '+expected);}
async function consentTap(which=1,required=false){
 await sleep(500);adb(['shell','uiautomator','dump','/sdcard/kpv-native.xml']);
 const xml=adb(['shell','cat','/sdcard/kpv-native.xml']);
 const tag=xml.split('<node').find(n=>n.includes('resource-id="android:id/button'+which+'"'));
 const match=tag?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
 if(!xml.includes('com.android.vpndialogs')||!match){if(required)throw Error('Expected native VPN consent dialog');return false;}
 if(which===2)shot('final-native-consent.png');
 const [,x1,y1,x2,y2]=match.map(Number);adb(['shell','input','tap',String(Math.round((x1+x2)/2)),String(Math.round((y1+y2)/2))]);return true;
}
async function connect(){const start=Date.now();toggle();await consentTap();const v=await waitFor('Подключено');return {...v,ms:Date.now()-start};}
async function stop(){toggle();return waitFor('Не подключено');}
async function probe(action,url){adb(['logcat','-c']);const args=['shell','am','start','-n','ru.kartoshka.vpn.probe/.ProbeActivity','--es','action',action];if(url)args.push('--es','url',url);adb(args);const start=Date.now();let text='';while(Date.now()-start<30000){await sleep(500);text=adb(['logcat','-d','-s','KPV_PROBE:I']);if(action==='dns'?/PROBE_DNS_(OK|FAIL)/.test(text):/PROBE_HTTP( status=|_FAIL)/.test(text))break;}writeFileSync(resolve(out,`probe-${action}-${++probeCount}.txt`),text);return text;}
async function selectProvider(index=0){return ev(`(()=>{document.querySelector('[data-nav=servers]').click();const rows=[...document.querySelectorAll('.server-row')].filter(x=>!x.innerText.includes('Local-'));if(rows.length<${index+1})throw Error('Provider nodes missing');rows[${index}].click();document.querySelector('[data-nav=home]').click();return rows.length})()`);}
const IP_URL='https://api.ipify.org';
function extractIp(text){assert.match(text,/status=200.*body=([0-9.]+)/);return text.match(/body=([0-9.]+)/)[1];}
try{
 adb(['shell','am','force-stop','ru.kartoshka.vpn.probe']);
 home();if(status().status==='Подключено')await stop();
 const baselineIp=extractIp(await probe('http',IP_URL));pass('baseline HTTPS without VPN',{baselineIp});
 await selectProvider();adb(['shell','appops','set','ru.kartoshka.vpn','ACTIVATE_VPN','default']);toggle();await consentTap(2,true);await waitFor('Не подключено');pass('real native consent denial returns to idle');
 const first=await connect();pass('provider connect after repeated native consent',{ms:first.ms});
 const vpnIp=extractIp(await probe('http',IP_URL));assert.notEqual(vpnIp,baselineIp);pass('HTTPS from separate UID and changed public IP',{vpnIp});
 assert.match(await probe('dns'),/PROBE_DNS_OK.*rcode=0.*answers=[1-9]/);pass('DNS through TUN from separate Android app');
 adb(['shell','input','keyevent','HOME']);await sleep(1500);assert.equal(extractIp(await probe('http',IP_URL)),vpnIp);adb(['shell','am','start','-n','ru.kartoshka.vpn/.MainActivity']);await sleep(800);home();assert.equal(status().status,'Подключено');pass('background HTTPS and foreground recovery');shot('final-home-connected.png');
 const geometry=ev(`(()=>{document.querySelector('[data-nav=servers]').click();document.querySelector('.main').scrollTop=0;const d=document.querySelector('.mobile-dock');const r=d.getBoundingClientRect();return {position:getComputedStyle(d).position,x:r.x,width:r.width,viewport:innerWidth,scrollWidth:document.documentElement.scrollWidth}})()`);assert.equal(geometry.position,'static');assert.ok(geometry.x>=0&&geometry.x+geometry.width<=geometry.viewport+1);assert.ok(geometry.scrollWidth<=geometry.viewport+1);pass('server dock in flow without horizontal overflow',geometry);shot('final-servers-top.png');ev('document.querySelector(".main").scrollTop=99999');shot('final-servers-bottom.png');home();assert.equal(ev('document.querySelectorAll(".mobile-dock").length'),0);pass('home has no duplicate dock');
 adb(['shell','am','start','-n','ru.kartoshka.vpn.probe/.ProbeActivity','--es','action','vpn']);await consentTap();await sleep(500);adb(['shell','am','start','-n','ru.kartoshka.vpn/.MainActivity']);home();const revoke=await waitFor('Ошибка');pass('real Android onRevoke syncs UI',{ms:revoke.ms});adb(['shell','am','start','-n','ru.kartoshka.vpn.probe/.ProbeActivity','--es','action','stopvpn']);await sleep(500);
 assert.equal(extractIp(await probe('http',IP_URL)),baselineIp);pass('stopped VPN restores baseline public IP');
 const bad='vless://11111111-1111-4111-8111-111111111111@10.0.2.2:18444?security=none&encryption=none&type=tcp#Local-Unavailable-Test';
 ev(`(()=>{document.querySelector('[data-nav=servers]').click();document.querySelector('[data-action=add]').click();const i=document.querySelector('#import-input');i.value=${JSON.stringify(bad)};i.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('[data-action=import]').click();return true})()`);await sleep(500);
 ev(`(()=>{const n=[...document.querySelectorAll('.server-row')].find(x=>x.innerText.includes('Local-Unavailable-Test'));if(!n)throw Error('Missing fixture');n.click();document.querySelector('[data-nav=home]').click();return true})()`);
 const started=Date.now();toggle();await consentTap();const badResult=await waitFor('Ошибка');assert.ok(badResult.value.error);const errorMs=Date.now()-started;assert.ok(errorMs<18000);pass('unavailable server gives bounded error, not connected',{ms:errorMs});shot('final-unavailable-error.png');
 toggle();await sleep(400);toggle();await waitFor('Не подключено');await sleep(9000);assert.equal(status().status,'Не подключено');pass('cancel remains idle after late startup probe');
 const count=await selectProvider(1);const second=await connect();assert.notEqual(extractIp(await probe('http',IP_URL)),baselineIp);pass('second provider node reconnect and HTTPS',{ms:second.ms,visibleProviderRows:count});await stop();home();pass('final APK acceptance complete; VPN disconnected');
}catch(error){writeFileSync(resolve(out,'failure.txt'),error.stack);console.error(error.message);process.exitCode=1;}
