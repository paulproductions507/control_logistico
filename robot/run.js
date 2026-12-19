/* Robot gratuito del resumen semanal.
   La decisión de enviar o no se toma AQUÍ, con un archivo de estado propio (rama «robot-state» del repositorio),
   no con datos de la aplicación: así un envío no puede repetirse aunque alguien tenga la app abierta. */
const puppeteer = require('puppeteer');
const crypto = require('crypto');
const fs = require('fs');
const { APP_URL, ROBOT_EMAIL, ROBOT_PASS, DROPBOX_REFRESH_TOKEN } = process.env;
const STATE = process.env.STATE_FILE || 'estado/estado.json';
const DBX_KEY = '7pwhxr8uwihw96r', DBX_DIR = '/compras/pendientes';
if (!APP_URL || !ROBOT_EMAIL || !ROBOT_PASS) { console.error('Faltan APP_URL, ROBOT_EMAIL o ROBOT_PASS'); process.exit(1); }

/* ---- tiempo (Panamá = UTC-5 todo el año) ---- */
const paNow = () => new Date(Date.now() - 5 * 3600e3);
const pad = x => String(x).padStart(2, '0');
const paTxt = () => paNow().toISOString().slice(0, 16).replace('T', ' ');
function ocurrencia(c) {
  const [hh, mm] = String(c.progHora || '15:00').split(':').map(Number), n = paNow();
  let o = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), hh || 0, mm || 0);
  o -= ((n.getUTCDay() - c.progDia + 7) % 7) * 864e5;
  if (o > n.getTime()) o -= 7 * 864e5;
  const d = new Date(o);
  return { key: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`, pasado: n.getTime() - o };
}

/* ---- decisión: devuelve {accion:'enviar',key,motivo} o {accion:'nada',razon} ---- */
function decidir(cfg, st) {
  if (cfg.forzar && cfg.forzar !== st.forzarVisto) {
    st.forzarVisto = cfg.forzar;                       // se marca ANTES de enviar: una petición manual solo se atiende una vez
    if (Date.now() - cfg.forzar < 3 * 3600e3) return { accion: 'enviar', key: 'manual ' + paTxt(), motivo: 'manual' };
    return { accion: 'nada', razon: 'petición manual vencida (más de 3 h), se descarta' };
  }
  if (!cfg.progOn) return { accion: 'nada', razon: 'envío automático desactivado' };
  const o = ocurrencia(cfg), u = st.ultimo;
  if (u && u.k === o.key && u.ok) return { accion: 'nada', razon: 'ya se envió esta semana (' + o.key + ')' };
  if (o.pasado > 48 * 3600e3) return { accion: 'nada', razon: 'la fecha programada fue hace más de 48 h; espera a la próxima' };
  if (((st.intentos || {})[o.key] || 0) >= 3) return { accion: 'nada', razon: '3 intentos fallidos para ' + o.key };
  return { accion: 'enviar', key: o.key, motivo: 'programado' };
}

/* ---- Dropbox ---- */
async function dbxToken() {
  const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: DROPBOX_REFRESH_TOKEN, client_id: DBX_KEY }) });
  const j = await r.json();
  if (!r.ok) throw new Error('Dropbox no autorizó (' + (j.error || r.status) + ')');
  return j.access_token;
}
const dbxHash = buf => {
  const p = [];
  for (let i = 0; i < buf.length; i += 4194304) p.push(crypto.createHash('sha256').update(buf.subarray(i, i + 4194304)).digest());
  return crypto.createHash('sha256').update(Buffer.concat(p)).digest('hex');
};
async function subir(token, nombre, obj, dir = DBX_DIR) {
  const buf = Buffer.from(JSON.stringify(obj, null, 1), 'utf8');
  const arg = JSON.stringify({ path: dir + '/' + nombre.replace(/[\\/:*?"<>|]/g, '-'), mode: 'overwrite', mute: true })
    .replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  let fallo;
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await fetch('https://content.dropboxapi.com/2/files/upload', { method: 'POST', body: buf,
        headers: { Authorization: 'Bearer ' + token, 'Dropbox-API-Arg': arg, 'Content-Type': 'application/octet-stream' } });
      if (!r.ok) throw new Error('Dropbox respondió ' + r.status);
      const j = await r.json();
      if (j.size === buf.length && j.content_hash === dbxHash(buf)) return;
      throw new Error('El archivo llegó incompleto');
    } catch (e) { fallo = e; if (i < 3) await new Promise(ok => setTimeout(ok, 2000 * i)); }
  }
  throw fallo;
}

const leer = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return {}; } };
const guardar = st => { fs.mkdirSync(require('path').dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(st, null, 1)); };

if (process.argv[2] === '--test') {                      // prueba de la lógica sin abrir nada
  const cfg = { progOn: true, progDia: 5, progHora: '15:00', forzar: 0 };
  console.log(decidir(cfg, {}), decidir(cfg, { ultimo: { k: ocurrencia(cfg).key, ok: true } }));
  process.exit(0);
}

(async () => {
  const st = leer();
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  let fallo = null;
  try {
    const page = await browser.newPage();
    await page.emulateTimezone('America/Panama');
    page.on('pageerror', e => console.log('pageerror:', e.message));
    await page.goto(APP_URL, { waitUntil: 'networkidle2', timeout: 90000 });
    await page.waitForSelector('#ctl-e', { visible: true, timeout: 60000 });
    await page.type('#ctl-e', ROBOT_EMAIL);
    await page.type('#ctl-p', ROBOT_PASS);
    await page.click('#cl-f .cl-btn');
    await page.waitForFunction(() => typeof window.rsRobotListo === 'function' && window.rsRobotListo(), { timeout: 120000, polling: 1000 });
    const cfg = await page.evaluate(() => window.rsRobotCfg());
    const d = decidir(cfg, st);
    console.log('Decisión:', JSON.stringify(d));
    const marca = { estado: 'visto' };
    if (d.accion === 'enviar') {
      marca.estado = 'listo'; marca.key = d.key; marca.motivo = d.motivo; marca.prueba = cfg.prueba;
      try {
        const r = await page.evaluate(() => window.rsRobotBuild());
        if (r.out.length) { const t = await dbxToken(); for (const f of r.out) { await subir(t, f.nombre, f.pay); console.log('Subido:', f.nombre); } }
        marca.ok = true; marca.n = r.out.length;
        st.ultimo = { k: d.key, ok: true, n: r.out.length, fecha: paTxt(), motivo: d.motivo, prueba: cfg.prueba };
      } catch (e) {
        fallo = e; marca.ok = false; marca.error = e.message;
        st.ultimo = { k: d.key, ok: false, fecha: paTxt(), motivo: d.motivo, error: e.message };
        if (d.motivo === 'programado') { st.intentos = st.intentos || {}; st.intentos[d.key] = (st.intentos[d.key] || 0) + 1; }
      }
    }
    /* Respaldo diario: 7 copias rotativas (diario-lun…dom) + 12 mensuales, en Dropbox /respaldos (no toca los flujos) */
    const hoy = paTxt().slice(0, 10);
    if (st.respaldo !== hoy) {
      try {
        const txt = await page.evaluate(() => window.rsRobotBackup()), obj = JSON.parse(txt);
        if (!obj.resumen.ordenes) throw new Error('el respaldo salió vacío; no se sube para no pisar uno bueno');
        const t = await dbxToken(), dow = ['dom', 'lun', 'mar', 'mie', 'jue', 'vie', 'sab'][paNow().getUTCDay()];
        await subir(t, `diario-${dow}.json`, obj, '/respaldos');
        await subir(t, `mensual-${hoy.slice(5, 7)}.json`, obj, '/respaldos');
        st.respaldo = hoy; console.log('Respaldo OK:', obj.resumen.ordenes, 'órdenes,', Math.round(txt.length / 1024), 'KB');
      } catch (e) { fallo = fallo || e; console.error('Respaldo falló:', e.message); }
    }
    guardar(st);                                          // el estado queda escrito aunque falle el aviso a la app
    try { await page.evaluate(m => window.rsRobotMarca(m), marca); } catch (e) { console.log('Aviso a la app no confirmado:', e.message); }
  } catch (e) { fallo = e; console.error(e); guardar(st); }
  finally { await browser.close(); }
  if (fallo) { console.error('FALLÓ:', fallo.message); process.exit(1); }
})();
