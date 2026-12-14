// Mise à jour de la course (chaque lundi, ou en direct si config « direct »: true).
// Lit les ventes nettes (avant taxes) par vendeur dans Shopify, calcule les positions,
// écrit data/race.json (public : positions seulement) et data/vault.json (chiffres chiffrés).
//
// Variables d'environnement (secrets GitHub) :
//   SHOPIFY_SHOP           ex. ywj29m-uh.myshopify.com
//   SHOPIFY_CLIENT_ID      identifiant de l'app (Dev Dashboard)
//   SHOPIFY_CLIENT_SECRET  secret de l'app
//   CODES_ACCES            JSON : {"v1":"code", "v2":"code", ..., "admin":["code JF","code Julie-Han"]}
//   SHOPIFY_API_VERSION    optionnel, défaut 2026-10
//
// Mode démo : node scripts/update.mjs --demo  (données inventées, codes demo1..demo5 et demoadmin)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';

const subtle = webcrypto.subtle;
const ROOT = new URL('../', import.meta.url);
const cfg = JSON.parse(await readFile(new URL('config.json', ROOT), 'utf8'));
const DEMO = process.argv.includes('--demo');
const ITERATIONS = 250000;
// Commandes à attribuer à un autre vendeur que celui choisi au POS : { "#1017": "vinny" }
const REATTR = Object.fromEntries(Object.entries(cfg.reattributions || {}).map(([c, id]) => [c.trim().replace(/^#?/, '#'), id]));
for (const [c, id] of Object.entries(REATTR)) if (!cfg.vendeurs.some((v) => v.id === id)) throw new Error(`Réattribution ${c} : vendeur inconnu « ${id} »`);

// ---------- dates ----------
const iso = (d) => d.toISOString().slice(0, 10);
const parse = (s) => new Date(s + 'T12:00:00Z');
const addDays = (s, n) => { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const mondayOf = (s) => { const d = parse(s); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return iso(d); };
const todayToronto = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());

// La course dure un mois civil. Les chevaux avancent chaque lundi avec les ventes
// jusqu'au dimanche ; le 1er du mois, on affiche le résultat final du mois précédent,
// et la nouvelle course repart le lendemain. DATE_COURSE (AAAA-MM-JJ) simule une autre date.
const { objectifCompagnie } = cfg.saison; // objectif annuel ; la course en utilise le douzième
const objectifMois = objectifCompagnie / 12;
const refDate = process.env.DATE_COURSE || (DEMO ? '2027-01-25' : todayToronto());
const debutMois = (d) => d.slice(0, 8) + '01';
const finMois = (d) => { const x = parse(debutMois(d)); x.setUTCMonth(x.getUTCMonth() + 1); x.setUTCDate(0); return iso(x); };
const joursEntre = (a, b) => Math.round((parse(b) - parse(a)) / 86400000);
let terminee = refDate.slice(8) === '01';
let debut = debutMois(terminee ? addDays(refDate, -1) : refDate);
let fin = finMois(debut);
// Dernier jour compté : la veille du 1er (course terminée), sinon le dernier dimanche.
// Mode direct (config « direct »: true) : les ventes comptent jusqu'à aujourd'hui, semaine en cours comprise.
const DIRECT = !!cfg.direct;
let coupure = terminee ? fin : (DIRECT ? refDate : addDays(mondayOf(refDate), -1));
if (coupure > fin) coupure = fin;
// Avant la toute première course, les animaux attendent à la barrière.
const premiere = cfg.saison.premiereSaison;
if (premiere && debut < premiere) { debut = debutMois(premiere); fin = finMois(debut); terminee = false; coupure = addDays(debut, -1); }
const joursMois = joursEntre(debut, fin) + 1;
const allWeeks = [];
for (let w = mondayOf(debut); w <= fin; w = addDays(w, 7)) allWeeks.push(w);
const finSemaine = (w) => { const f = addDays(w, 6); return f > fin ? fin : f; };
// Dernier jour compté d'une semaine (la semaine en cours s'arrête à aujourd'hui en mode direct).
const finCompte = (w) => { const f = finSemaine(w); return f > coupure ? coupure : f; };
// Part du mois écoulée à la fin de la n-ième semaine (0 à 1).
const avancementAt = (n) => (n ? (joursEntre(debut, finCompte(allWeeks[n - 1])) + 1) / joursMois : 0);

// ---------- Shopify ----------
async function shopifyRows(sinceDate, untilDate) {
  const shop = process.env.SHOPIFY_SHOP;
  const version = process.env.SHOPIFY_API_VERSION || '2026-10';
  const tokRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.SHOPIFY_CLIENT_ID,
      client_secret: process.env.SHOPIFY_CLIENT_SECRET,
    }),
  });
  if (!tokRes.ok) throw new Error(`Jeton Shopify refusé (${tokRes.status}) : ${await tokRes.text()}`);
  const { access_token } = await tokRes.json();

  // Une ligne par jour, commande et vendeur : vendeur à la caisse et vendeur attribué dans le POS.
  const q = `FROM sales SHOW net_sales, taxes, total_sales GROUP BY day, order_name, customer_name, staff_member_name, assisting_staff_member_name SINCE ${sinceDate} UNTIL ${untilDate} LIMIT 10000`;
  const res = await fetch(`https://${shop}/admin/api/${version}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': access_token },
    body: JSON.stringify({
      query: 'query($q: String!) { shopifyqlQuery(query: $q) { parseErrors tableData { columns { name } rows } } }',
      variables: { q },
    }),
  });
  const json = await res.json();
  if (json.errors?.length) throw new Error('Erreur GraphQL : ' + JSON.stringify(json.errors));
  const r = json.data.shopifyqlQuery;
  if (r.parseErrors?.length) throw new Error('Erreur ShopifyQL : ' + r.parseErrors.join('; '));
  const cols = r.tableData.columns.map((c) => c.name);
  let rows = r.tableData.rows;
  if (typeof rows === 'string') rows = JSON.parse(rows);
  return rows.map((row) => (Array.isArray(row) ? Object.fromEntries(cols.map((c, i) => [c, row[i]])) : row));
}

// ---------- test de connexion ----------
if (process.env.TEST_SHOPIFY === 'true') {
  const t = todayToronto();
  const rows = await shopifyRows(addDays(t, -60), t);
  const noms = {};
  for (const r of rows) if (r.staff_member_name) noms[r.staff_member_name] = (noms[r.staff_member_name] || 0) + (Number(r.net_sales) || 0);
  console.log('Connexion Shopify réussie. Noms POS vus dans les ventes des 60 derniers jours :');
  for (const [n, v] of Object.entries(noms)) console.log(`  « ${n} » : ${v.toFixed(2)} $`);
  process.exit(0);
}

// ---------- démo ----------
function demoRows(weeks) {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const forces = [1.15, 0.95, 1.05, 0.8, 0.9];
  const rows = [];
  const clients = ['Marc Tremblay', 'Julien Gagnon', 'Groupe Roy', 'Simon Côté', 'Éric Bouchard', 'Louis Gauthier', 'Atelier Morin'];
  let no = 1001;
  for (const w of weeks) {
    cfg.vendeurs.forEach((v, i) => {
      const n = 3 + Math.floor(rnd() * 5);
      for (let j = 0; j < n; j++) {
        const sales = Math.round(((1300 + rnd() * 2600) * forces[i % forces.length]) / 50) * 50;
        const day = addDays(w, Math.floor(rnd() * 6));
        const base = { day, order_name: '#' + no++, customer_name: clients[Math.floor(rnd() * clients.length)], staff_member_name: v.nom };
        if (rnd() < 0.15) { // vente partagée avec un autre vendeur
          const o = cfg.vendeurs[(i + 1) % cfg.vendeurs.length];
          rows.push({ ...base, assisting_staff_member_name: v.nom, net_sales: String(sales / 2), total_sales: String((sales / 2) * 1.14975) });
          rows.push({ ...base, assisting_staff_member_name: o.nom, net_sales: String(sales / 2), total_sales: String((sales / 2) * 1.14975) });
        } else rows.push({ ...base, assisting_staff_member_name: null, net_sales: String(sales), total_sales: String(sales * 1.14975) });
      }
    });
  }
  return rows;
}

// ---------- chiffrement ----------
const normCode = (c) => String(c).toLowerCase().replace(/[^a-z0-9]/g, '');
const b64 = (buf) => Buffer.from(buf).toString('base64');

async function deriveKey(code, salt) {
  const base = await subtle.importKey('raw', new TextEncoder().encode(normCode(code)), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' }, base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
}
async function encrypt(code, salt, payload) {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(code, salt);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(payload)));
  return { iv: b64(iv), ct: b64(ct) };
}

// ---------- calcul ----------
const today = refDate;
const done = allWeeks.filter((w) => (DIRECT ? w <= coupure : finSemaine(w) <= coupure)); // semaines comptées
const k = done.length;

let rows = [];
if (k > 0) {
  rows = DEMO ? demoRows(done) : await shopifyRows(debut, finCompte(done[k - 1]));
}

const byName = new Map();
cfg.vendeurs.forEach((v) => [v.nom, ...(v.nomsPOS || [])].forEach((n) => byName.set(n.trim().toLowerCase(), v.id)));
const weekIdx = new Map(done.map((w, i) => [w, i]));
const stats = Object.fromEntries(cfg.vendeurs.map((v) => [v.id, { semaines: Array(k).fill(0), commandes: 0 }]));
const nonAttribue = {};
let totalCompagnie = 0;

// Vendeur d'une ligne : réattribution de config.json, sinon vendeur attribué dans le POS,
// sinon vendeur connecté à la caisse.
const commandes = new Map();
for (const row of rows) {
  const amount = Number(row.net_sales) || 0;
  const avecTaxes = Number(row.total_sales) || 0;
  const day = String(row.day || '').slice(0, 10);
  const wi = weekIdx.get(mondayOf(day));
  if (wi === undefined || (!amount && !avecTaxes)) continue;
  totalCompagnie += amount;
  const caisse = (row.staff_member_name || '').trim();
  const attribue = (row.assisting_staff_member_name || '').trim();
  const cmd = row.order_name ? String(row.order_name).trim().replace(/^#?/, '#') : null;
  const id = (cmd && REATTR[cmd]) || byName.get(attribue.toLowerCase()) || byName.get(caisse.toLowerCase());
  if (!id) { const n = attribue || caisse || '(sans vendeur)'; nonAttribue[n] = (nonAttribue[n] || 0) + amount; }
  else stats[id].semaines[wi] += amount;
  if (!cmd) continue;
  const o = commandes.get(cmd) || { cmd, date: day, client: '', parts: {}, net: 0, total: 0 };
  if (day < o.date) o.date = day;
  if (!o.client && row.customer_name) o.client = String(row.customer_name).trim();
  o.net += amount; o.total += avecTaxes;
  const cle = id || '?';
  o.parts[cle] = (o.parts[cle] || 0) + amount;
  commandes.set(cmd, o);
}
const r2 = (x) => Math.round(x * 100) / 100;
const listeCommandes = [...commandes.values()]
  .map((o) => ({ ...o, net: r2(o.net), total: r2(o.total), parts: Object.fromEntries(Object.entries(o.parts).filter(([, a]) => Math.abs(a) >= 0.005).map(([i, a]) => [i, r2(a)])) }))
  .filter((o) => Object.keys(o.parts).length || o.total)
  .sort((a, b) => (b.date + b.cmd).localeCompare(a.date + a.cmd, 'fr', { numeric: true }));
for (const o of listeCommandes) for (const [id, a] of Object.entries(o.parts)) if (stats[id] && a > 0) stats[id].commandes += 1;

const cumulAt = (id, n) => stats[id].semaines.slice(0, n).reduce((a, b) => a + b, 0);
const rankAt = (n) => {
  const order = cfg.vendeurs.map((v) => ({ id: v.id, t: cumulAt(v.id, n) })).sort((a, b) => b.t - a.t);
  const ranks = {}; order.forEach((o, i) => { ranks[o.id] = i > 0 && o.t === order[i - 1].t ? ranks[order[i - 1].id] : i + 1; });
  return { ranks, max: order[0]?.t || 0, leader: order[0]?.t > 0 ? order[0].id : null };
};
const posAt = (id, n) => { const { max } = rankAt(n); return max > 0 ? (cumulAt(id, n) / max) * avancementAt(n) : 0; };

const now = rankAt(k);
const prev = rankAt(Math.max(0, k - 1));

// série en tête du meneur actuel
let serie = 0;
if (now.leader) for (let n = k; n >= 1 && rankAt(n).leader === now.leader; n--) serie++;

// sprint de la semaine : meilleure semaine la plus récente
let sprint = null, best = 0;
if (k > 0) cfg.vendeurs.forEach((v) => { const s = stats[v.id].semaines[k - 1]; if (s > best) { best = s; sprint = v.id; } });

// plus forte remontée
let remontee = null, gain = 0;
if (k > 1) cfg.vendeurs.forEach((v) => { const g = prev.ranks[v.id] - now.ranks[v.id]; if (g > gain) { gain = g; remontee = v.id; } });

const positions = cfg.vendeurs.map((v) => posAt(v.id, k)).sort((a, b) => b - a);
const photoFinish = k > 0 && positions.length > 1 && positions[0] > 0 && (positions[0] - positions[1]) / positions[0] < 0.03;

const objectifPerso = objectifMois / cfg.vendeurs.length;
const race = {
  demo: DEMO,
  titre: cfg.titre,
  misAJour: new Date().toISOString(),
  direct: DIRECT,
  saison: { debut, fin, terminee, prochaineCourse: terminee ? addDays(refDate, 1) : null, semaine: k, semainesTotal: allWeeks.length,
    derniereSemaine: k ? (done[k - 1] < debut ? debut : done[k - 1]) : null, jours: joursMois, avancement: avancementAt(k) },
  compagniePct: cfg.afficherObjectifCompagniePourTous ? totalCompagnie / objectifMois : null,
  faits: { meneur: now.leader, serieTete: serie, sprint, remontee, remonteeRangs: gain, photoFinish },
  vendeurs: cfg.vendeurs.map((v, i) => ({
    id: v.id, nom: v.nom, icone: v.icone, animal: v.animal || null, couleur: v.couleur, couloir: i + 1,
    position: posAt(v.id, k), positionPrec: posAt(v.id, Math.max(0, k - 1)),
    rang: k ? now.ranks[v.id] : null, rangPrec: k > 1 ? prev.ranks[v.id] : null,
  })),
};

// ---------- coffre chiffré ----------
const codes = DEMO
  ? { ...Object.fromEntries(cfg.vendeurs.map((v, i) => [v.id, `demo${i + 1}`])), admin: ['demoadmin'] }
  : JSON.parse(process.env.CODES_ACCES || '{}');

const basePayload = (v) => {
  const s = stats[v.id]; const total = cumulAt(v.id, k);
  return {
    role: 'vendeur', id: v.id, nom: v.nom, total, commandes: s.commandes,
    semaine: k ? s.semaines[k - 1] : 0, meilleure: Math.max(0, ...s.semaines),
    moyenne: k ? total / k : 0, panier: s.commandes ? total / s.commandes : 0,
    objectifPerso, historique: s.semaines, semaines: done.map((w) => (w < debut ? debut : w)),
  };
};
const mesCommandes = (v) => listeCommandes.filter((o) => o.parts[v.id] !== undefined);
const compagnie = { total: totalCompagnie, objectif: objectifMois, projection: k ? totalCompagnie / avancementAt(k) : 0 };
// chiffresVisiblesPourTous : chaque vendeur voit aussi les chiffres de toute l'équipe.
const naListe = Object.entries(nonAttribue).map(([nom, total]) => ({ nom, total }));
const vendeurPayload = (v) => cfg.chiffresVisiblesPourTous
  ? { ...basePayload(v), commandesListe: mesCommandes(v), equipe: { compagnie, vendeurs: cfg.vendeurs.map(basePayload), commandesListe: listeCommandes, nonAttribue: naListe } }
  : { ...basePayload(v), commandesListe: mesCommandes(v) };
const adminPayload = {
  role: 'admin',
  compagnie,
  vendeurs: cfg.vendeurs.map(basePayload),
  commandesListe: listeCommandes,
  nonAttribue: naListe,
  semaines: done.map((w) => (w < debut ? debut : w)),
};

// Rien de neuf depuis la dernière lecture : on n'écrit rien (pas de publication inutile).
const empreinte = (await subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ ...race, misAJour: null, codes, a: adminPayload, v: cfg.vendeurs.map(vendeurPayload) })))) ;
const emp = Buffer.from(empreinte).toString('hex');
const empFile = new URL('data/empreinte.txt', ROOT);
const ancienne = await readFile(empFile, 'utf8').catch(() => '');
if (!DEMO && ancienne.trim() === emp) { console.log('Aucune nouvelle vente : rien à publier.'); process.exit(0); }

const salt = webcrypto.getRandomValues(new Uint8Array(16));
const entries = [];
for (const v of cfg.vendeurs) {
  if (!codes[v.id]) { console.warn(`Aucun code pour ${v.id} (${v.nom})`); continue; }
  entries.push(await encrypt(codes[v.id], salt, vendeurPayload(v)));
}
for (const c of [].concat(codes.admin || [])) entries.push(await encrypt(c, salt, adminPayload));
entries.sort(() => webcrypto.getRandomValues(new Uint8Array(1))[0] - 128); // ordre aléatoire

await mkdir(new URL('data/', ROOT), { recursive: true });
await writeFile(new URL('data/race.json', ROOT), JSON.stringify(race, null, 2));
if (!DEMO) await writeFile(empFile, emp + '\n');
await writeFile(new URL('data/vault.json', ROOT), JSON.stringify({ salt: b64(salt), iterations: ITERATIONS, entries }, null, 2));

console.log(`Semaines terminées : ${k}/${allWeeks.length} · ventes du mois : ${totalCompagnie.toFixed(2)} $`);
if (Object.keys(nonAttribue).length) console.log('Noms POS non reliés à un vendeur :', nonAttribue);
