// Worker arsip BMKG — Node.js 22, dijalankan GitHub Actions, bukan Vercel.
// Tidak mengubah struktur database, tidak menghapus arsip/cache lama.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const N = 177, SLOT = 3 * 3600_000, MIN_SLOTS = 8;
const FIELDS = ['suhu','kelembapan','angin','tutupan_awan','curah_hujan'];
const cacheTable = 'cache_prakiraan_kelurahan';
const archiveTable = 'riwayat_cuaca';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function utc(value) {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  if (!/(Z|[+-]\d{2}:\d{2})$/i.test(s)) s += 'Z';
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function numeric(v) { return v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v); }
function text(v) { return typeof v === 'string' && v.trim() ? v.trim() : null; }
function districtCode(v) { return 'KEC_' + v.trim().toUpperCase().replace(/\s+/g,'_'); }
function slotOf(v) { const t = Date.parse(v); return Number.isFinite(t) ? Math.floor(t/SLOT)*SLOT : null; }
function mode(values) {
  const counts = new Map();
  for (const v of values) if (v != null && v !== '') counts.set(v,(counts.get(v)||0)+1);
  return [...counts].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}
function average(rows, key, decimals) {
  const vals = rows.map(r=>numeric(r[key])).filter(v=>v!==null);
  if (!vals.length) return null;
  const f = 10**decimals;
  return Math.round(vals.reduce((a,b)=>a+b,0)/vals.length*f)/f;
}
export function regionsFromGeoJSON(g) {
  const regions = (g.features||[]).map(f=>({adm4:String(f.properties?.adm4||'').trim(),kelurahan:String(f.properties?.Kelurahan||'').trim(),kecamatan:String(f.properties?.Kecamatan||'').trim()}));
  if(regions.length!==N || new Set(regions.map(r=>r.adm4)).size!==N || new Set(regions.map(r=>r.kecamatan)).size!==16 || regions.some(r=>!r.adm4||!r.kelurahan||!r.kecamatan)) throw new Error('GeoJSON wajib berisi 177 adm4 unik dan 16 kecamatan.');
  return regions;
}
export function parseForecast(data, region) {
  const items=(data?.data||[]).flatMap(group=>Array.isArray(group.cuaca)?group.cuaca.flat():[]);
  const unique = new Map();
  for(const w of items) {
    if(!w || typeof w!=='object') continue;
    const analysis_date=utc(w.analysis_date), waktu=utc(w.utc_datetime)||utc(w.datetime);
    if(!analysis_date||!waktu) continue;
    const row={...region,analysis_date,waktu,suhu:numeric(w.t),kelembapan:numeric(w.hu),angin:numeric(w.ws),arah_angin:text(w.wd),tutupan_awan:numeric(w.tcc),curah_hujan:numeric(w.tp),kondisi_cuaca:text(w.weather_desc)};
    // Jangan anggap respons tanpa parameter inti sebagai data berhasil.
    if(row.suhu===null||row.kelembapan===null||row.kondisi_cuaca===null) continue;
    unique.set(`${analysis_date}|${waktu}`,row);
  }
  return [...unique.values()];
}
function buildSlots(rows, regions, target) {
  const expected=new Map(regions.map(r=>[r.adm4,r]));
  const groups=new Map();
  for(const r of rows) {
    if(utc(r.analysis_date)!==target || !expected.has(r.adm4)) continue;
    if(numeric(r.suhu)===null||numeric(r.kelembapan)===null||!text(r.kondisi_cuaca)) continue;
    const slot=slotOf(r.waktu); if(slot===null) continue;
    if(!groups.has(slot)) groups.set(slot,new Map());
    const m=groups.get(slot), prior=m.get(r.adm4);
    // Aturan lama: jika dua timestamp jatuh di slot tiga jam yang sama,
    // gunakan timestamp paling akhir, tanpa mengganti nilai prakiraan asli.
    if(!prior || Date.parse(r.waktu)>Date.parse(prior.waktu)) m.set(r.adm4,{...r,...expected.get(r.adm4)});
  }
  return groups;
}
export function aggregate(rows, regions, target) {
  const groups=buildSlots(rows,regions,target);
  const ordered=[...groups.keys()].sort((a,b)=>a-b);
  const complete=ordered.filter(t=>groups.get(t).size===N);
  if(!complete.length) return {ok:false,reason:'Tidak ada slot lengkap 177 kelurahan.',repair:regions.map(r=>r.adm4)};
  const first=complete[0], last=complete.at(-1), repair=new Set();
  const selected=[];
  for(let t=first;t<=last;t+=SLOT) {
    const group=groups.get(t)||new Map();
    if(group.size!==N) {
      for(const r of regions) if(!group.has(r.adm4)) repair.add(r.adm4);
    } else selected.push(t);
  }
  if(repair.size) return {ok:false,reason:'Ada slot tidak lengkap di tengah horizon.',repair:[...repair]};
  if(selected.length<MIN_SLOTS) return {ok:false,reason:`Slot lengkap hanya ${selected.length}; minimal ${MIN_SLOTS}.`,repair:regions.map(r=>r.adm4)};
  const result=[];
  function add(list,code,name,level,t) {
    result.push({kode_wilayah:code,nama_wilayah:name,tingkat_wilayah:level,analysis_date:target,waktu:new Date(t).toISOString(),
      suhu:average(list,'suhu',0),kelembapan:average(list,'kelembapan',0),angin:average(list,'angin',1),arah_angin:mode(list.map(r=>r.arah_angin)),tutupan_awan:average(list,'tutupan_awan',0),curah_hujan:average(list,'curah_hujan',2),kondisi_cuaca:mode(list.map(r=>r.kondisi_cuaca))});
  }
  for(const t of selected) {
    const list=[...groups.get(t).values()];
    add(list,'KOTA_SMG','Kota Semarang','KOTA',t);
    const districts=new Map();
    for(const r of list) { if(!districts.has(r.kecamatan)) districts.set(r.kecamatan,[]); districts.get(r.kecamatan).push(r); }
    if(districts.size!==16) throw new Error('Validasi 16 kecamatan gagal.');
    for(const [name,items] of districts) add(items,districtCode(name),name,'KECAMATAN',t);
  }
  if(result.length!==selected.length*17) throw new Error('Validasi jumlah hasil agregasi gagal.');
  return {ok:true,rows:result,slots:selected.length,ignored:ordered.length-selected.length};
}
function validArchive(rows, regions, target) {
  const expected=new Set(['KOTA_SMG',...regions.map(r=>districtCode(r.kecamatan))]);
  const slots=new Map();
  for(const r of rows) {
    if(utc(r.analysis_date)!==target || !expected.has(r.kode_wilayah)) return false;
    const t=Date.parse(r.waktu); if(!Number.isFinite(t)||t%SLOT!==0) return false;
    if(!slots.has(t)) slots.set(t,new Set());
    slots.get(t).add(r.kode_wilayah);
  }
  const ordered=[...slots.keys()].sort((a,b)=>a-b);
  return ordered.length>=MIN_SLOTS && rows.length===ordered.length*17 && ordered.every((t,i)=>slots.get(t).size===17 && (i===0||t-ordered[i-1]===SLOT));
}
function retryAfter(value) {
  if(!value) return 0;
  const n=Number(value); if(Number.isFinite(n)&&n>=0) return n*1000;
  return Math.max(0,Date.parse(value)-Date.now())||0;
}
export async function runArchive({regions,url,key,fetcher=fetch,wait=sleep,now=Date.now,log=console.log,runtimeMs=22*60_000,gapMs=1600,cooldownMs=65000}={}) {
  if(!url||!key) throw new Error('SUPABASE_URL atau SUPABASE_KEY belum diatur di GitHub Secrets.');
  url=url.replace(/\/$/,'');
  const deadline=now()+runtimeMs;
  const check=(reserve=0)=>{if(now()+reserve>=deadline)throw new Error('Batas waktu worker tercapai; cache tersimpan dapat dilanjutkan.');};
  async function pause(ms){check(ms+10000);await wait(ms);}
  async function db(path,options={}) {
    for(let attempt=1;attempt<=3;attempt++) {
      check(20000);
      let response;
      try { response=await fetcher(`${url}/rest/v1/${path}`,{...options,headers:{apikey:key,Authorization:`Bearer ${key}`,...options.headers},signal:AbortSignal.timeout(20000)}); }
      catch(e){if(attempt===3)throw new Error(`Supabase gagal diakses: ${e.message}`);await pause(attempt*2000);continue;}
      if(response.ok)return response;
      const body=await response.text();
      if(attempt<3&&(response.status===429||response.status>=500)){await pause(Math.max(attempt*3000,retryAfter(response.headers.get('retry-after'))));continue;}
      throw new Error(`Supabase HTTP ${response.status}: ${body.slice(0,350)}`);
    }
  }
  async function read(table,target){
    const out=[];
    for(let offset=0;;offset+=1000){
      const response=await db(`${table}?select=*&analysis_date=eq.${encodeURIComponent(target)}&order=id.asc&limit=1000&offset=${offset}`);
      const page=await response.json(); if(!Array.isArray(page))throw new Error('Respons database bukan array.');
      out.push(...page); if(page.length<1000)return out;
    }
  }
  async function save(table,rows,conflict){
    if(!rows.length)return;
    for(let i=0;i<rows.length;i+=500)await db(`${table}?on_conflict=${conflict}`,{method:'POST',headers:{'Content-Type':'application/json',Prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify(rows.slice(i,i+500))});
  }
  let lastStart=-Infinity, blockedUntil=0;
  async function bmkg(region){
    for(let attempt=1;attempt<=3;attempt++){
      const delay=Math.max(0,lastStart+gapMs-now(),blockedUntil-now()); if(delay)await pause(delay);
      check(20000);lastStart=now();
      let response;
      try{response=await fetcher(`https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4=${encodeURIComponent(region.adm4)}`,{signal:AbortSignal.timeout(15000)});}
      catch(e){log(`BMKG ${region.adm4}: ${e.name||'network error'} (${attempt}/3)`);if(attempt<3)await pause(3000*attempt);continue;}
      if(response.status===429){
        // Pendinginan berlaku untuk SEMUA request berikutnya; jangan potong Retry-After.
        blockedUntil=now()+Math.max(cooldownMs,retryAfter(response.headers.get('retry-after')));
        log(`BMKG 429 ${region.adm4}; cooldown global ${Math.ceil((blockedUntil-now())/1000)} detik.`);
        continue;
      }
      if(!response.ok){log(`BMKG HTTP ${response.status} ${region.adm4}`);if(response.status>=500&&attempt<3){await pause(3000*attempt);continue;}return [];}
      try { const parsed=parseForecast(await response.json(),region); if(parsed.length)return parsed; }
      catch(e){log(`Respons BMKG tidak valid ${region.adm4}: ${e.message}`);}
      if(attempt<3)await pause(3000*attempt);
    }
    return [];
  }
  let probe=[];
  for(const region of regions.slice(0,3)){probe=await bmkg(region);if(probe.length)break;}
  const dates=[...new Set(probe.map(r=>r.analysis_date))];
  if(!dates.length)throw new Error('Tidak dapat menentukan versi prakiraan BMKG.');
  if(dates.length!==1)throw new Error('Probe BMKG memuat beberapa versi; jalankan ulang setelah pembaruan stabil.');
  const target=dates[0];log(`Target analysis_date: ${target}`);
  const existingArchive=await read(archiveTable,target);
  if(validArchive(existingArchive,regions,target)){log(`SUDAH TERSIMPAN: ${target}; ${existingArchive.length} record.`);return {success:true,alreadyArchived:true,analysis_date:target,records:existingArchive.length};}
  await save(cacheTable,probe,'adm4,analysis_date,waktu');
  let cached=await read(cacheTable,target);
  let wanted=regions.filter(r=>!cached.some(c=>c.adm4===r.adm4&&numeric(c.suhu)!==null&&numeric(c.kelembapan)!==null&&text(c.kondisi_cuaca)));
  // Simpan per wilayah segera agar progres tetap aman saat proses terputus.
  for(let pass=1;pass<=3;pass++){
    log(`Putaran ${pass}: ${wanted.length} kelurahan perlu diambil/dilengkapi.`);
    for(let i=0;i<wanted.length;i++){
      const region=wanted[i], rows=await bmkg(region);
      const same=rows.filter(r=>r.analysis_date===target);
      if(rows.length&&!same.length){
        // Jangan campur analysis_date. Data lama tetap ada di cache.
        throw new Error(`Versi BMKG berganti saat pengambilan (${target}); jalankan workflow lagi untuk versi terbaru.`);
      }
      if(same.length)await save(cacheTable,same,'adm4,analysis_date,waktu');
      if((i+1)%10===0||i+1===wanted.length)log(`Putaran ${pass}: ${i+1}/${wanted.length} wilayah telah dicoba.`);
    }
    cached=await read(cacheTable,target);
    const covered=new Set(cached.filter(c=>numeric(c.suhu)!==null&&numeric(c.kelembapan)!==null&&text(c.kondisi_cuaca)).map(c=>c.adm4));
    const missing=regions.filter(r=>!covered.has(r.adm4));
    log(`Cache ${N-missing.length}/${N} kelurahan pada ${target}.`);
    if(missing.length){wanted=missing;continue;}
    const result=aggregate(cached,regions,target);
    if(!result.ok){log(`Validasi belum lolos: ${result.reason}`);const repair=new Set(result.repair);wanted=regions.filter(r=>repair.has(r.adm4));continue;}
    await save(archiveTable,result.rows,'kode_wilayah,analysis_date,waktu');
    const verified=await read(archiveTable,target);
    const actual=new Set(verified.map(r=>`${r.kode_wilayah}|${utc(r.waktu)}`));
    if(!result.rows.every(r=>actual.has(`${r.kode_wilayah}|${r.waktu}`))||!validArchive(verified,regions,target))throw new Error('Verifikasi ulang riwayat setelah penyimpanan gagal.');
    const summary={success:true,analysis_date:target,kelurahan:N,wilayah:17,slot_lengkap:result.slots,slot_tepi_diabaikan:result.ignored,records:verified.length};
    log(`ARSIP BERHASIL: ${JSON.stringify(summary)}`);return summary;
  }
  throw new Error(`Arsip ${target} belum lengkap setelah 3 putaran. Cache dipertahankan; cek log dan jalankan ulang.`);
}
async function main(){
  const raw=await readFile(new URL('../data/Kelurahan%20Semarang.geojson',import.meta.url),'utf8');
  const regions=regionsFromGeoJSON(JSON.parse(raw));
  const result=await runArchive({regions,url:process.env.SUPABASE_URL,key:process.env.SUPABASE_KEY});
  if(process.env.GITHUB_STEP_SUMMARY){const {appendFile}=await import('node:fs/promises');await appendFile(process.env.GITHUB_STEP_SUMMARY,`## Arsip prakiraan BMKG\n\n\`\`\`json\n${JSON.stringify(result,null,2)}\n\`\`\`\n`);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error(`ARSIP GAGAL: ${e.message}`);process.exitCode=1;});
