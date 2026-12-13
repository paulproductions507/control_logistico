/* Robot gratuito: abre la app con un usuario robot, la app decide si toca y genera los resúmenes,
   este script los sube a Dropbox (/compras/pendientes) y deja constancia en la app. */
const puppeteer = require('puppeteer');
const crypto = require('crypto');
const { APP_URL, ROBOT_EMAIL, ROBOT_PASS, DROPBOX_REFRESH_TOKEN } = process.env;
const DBX_KEY = '7pwhxr8uwihw96r', DBX_DIR = '/compras/pendientes';
if (!APP_URL || !ROBOT_EMAIL || !ROBOT_PASS) { console.error('Faltan APP_URL, ROBOT_EMAIL o ROBOT_PASS'); process.exit(1); }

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
async function subir(token, nombre, obj) {
  const buf = Buffer.from(JSON.stringify(obj, null, 1), 'utf8');
  const arg = JSON.stringify({ path: DBX_DIR + '/' + nombre.replace(/[\\/:*?"<>|]/g, '-'), mode: 'overwrite', mute: true })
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

(async () => {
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
    const r = await page.evaluate(() => window.rsRobot());
    console.log('Estado:', r.estado, r.key || '');
    const marca = { estado: r.estado, key: r.key, motivo: r.motivo, forzar: r.forzar, prueba: r.prueba };
    if (r.estado === 'listo') {
      try {
        if (r.out.length) { const t = await dbxToken(); for (const f of r.out) { await subir(t, f.nombre, f.pay); console.log('Subido:', f.nombre); } }
        marca.ok = true; marca.n = r.out.length;
      } catch (e) { marca.ok = false; marca.error = e.message; fallo = e; }
    }
    const guardado = await page.evaluate(m => window.rsRobotMarca(m), marca);
    if (!guardado) console.log('Aviso: no se pudo confirmar el registro en la app.');
  } catch (e) { fallo = e; console.error(e); }
  finally { await browser.close(); }
  if (fallo) { console.error('FALLÓ:', fallo.message); process.exit(1); }   // GitHub te avisa por correo cuando un robot falla
})();
