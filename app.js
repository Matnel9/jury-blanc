import { EntretienLive, MESSAGES_ERREUR, classerErreur } from './live.js';

const VERSION = '1.4.0';
const NOM_APPLI = 'Jury Blanc';
const API = 'https://generativelanguage.googleapis.com/v1beta';
const DUREE_PREPA = 10 * 60;
const DUREE_ENTRETIEN = 20 * 60;
const DUREE_TEST = 4 * 60;      // mode test rapide (réglages) : toutes les phases en accéléré
const SEUIL_COURT = 10 * 60;    // en dessous : bilan indicatif
const dureeEntretien = () => (lire('reglages', {}).modeTest ? DUREE_TEST : DUREE_ENTRETIEN);

// ---------- Stockage local ----------
const lire = (k, def) => { try { const v = localStorage.getItem('og_' + k); return v === null ? def : JSON.parse(v); } catch { return def; } };
const ecrire = (k, v) => localStorage.setItem('og_' + k, JSON.stringify(v));

const $ = (id) => document.getElementById(id);
const etat = { sujets: [], themes: {}, sujet: null, notes: '', live: null, minuteur: null, wakeLock: null, bilanEnCours: null };

// ---------- Utilitaires ----------
function toast(texte, type = 'erreur', duree = 6000) {
  const t = $('toast');
  t.textContent = texte;
  t.className = 'toast ' + (type === 'info' ? 'info' : '');
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), duree);
}
const fmt = (s) => `${String(Math.floor(Math.max(0, s) / 60)).padStart(2, '0')}:${String(Math.max(0, s) % 60).padStart(2, '0')}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function afficher(id, titre) {
  document.querySelectorAll('.ecran').forEach((e) => (e.hidden = e.id !== 'ecran-' + id));
  $('titre-ecran').textContent = titre || NOM_APPLI;
  const accueil = ['accueil', 'cle'].includes(id);
  $('btn-retour').hidden = accueil || id === 'entretien';
  $('btn-reglages').hidden = id === 'cle' || id === 'entretien';
  etat.ecran = id;
  window.scrollTo(0, 0);
}

// ---------- Clé API & modèles ----------
// Retire espaces, retours à la ligne, guillemets et caractères invisibles collés avec la clé.
const nettoyerCle = (v) => String(v ?? '').replace(/[\s"'«»“”‘’`]/g, '').replace(/[^\x21-\x7e]/g, '');
const cleApi = () => nettoyerCle(lire('cle', ''));
async function listerModeles(cle) {
  let r;
  try {
    r = await fetch(`${API}/models?pageSize=1000`, { headers: { 'x-goog-api-key': cle } });
  } catch {
    throw Object.assign(new Error(MESSAGES_ERREUR.reseau), { type: 'reseau' });
  }
  if (!r.ok) {
    const txt = await r.text();
    const type = r.status === 429 ? 'quota' : (r.status === 400 || r.status === 401 || r.status === 403) ? 'cle' : classerErreur(txt);
    let raison = '';
    try { raison = JSON.parse(txt).error?.message || ''; } catch {}
    throw Object.assign(new Error(MESSAGES_ERREUR[type] + (type === 'cle' ? '' : ` (${r.status})`)), { type, raison });
  }
  const { models = [] } = await r.json();
  return models.map((m) => ({ id: m.name.replace('models/', ''), nom: m.displayName, methodes: m.supportedGenerationMethods || [] }));
}

const PREF_LIVE = [/^gemini-4-live$/, /^gemini-3\.8-live$/, /live/, /native-audio/];
const PREF_TEXTE = [/^gemini-3\.8-flash$/, /^gemini-3\.6-flash$/, /^gemini-3-flash/, /^gemini-4-(carbon|neon|hydrogen)$/, /flash$/, /flash/, /pro/];

function choisirModeles(modeles) {
  const live = modeles.filter((m) => m.methodes.includes('bidiGenerateContent') && !/translate|tts|image|transcribe|robotics/i.test(m.id));
  const texte = modeles.filter((m) => m.methodes.includes('generateContent') && !/live|tts|image|embedding|audio|robotics|computer|lite|gemma|aqa|learnlm|transcribe|banana|lyria|antigravity|research|customtools|argon/i.test(m.id));
  const trier = (liste, prefs) => [...liste].sort((a, b) => {
    const r = (m) => { const i = prefs.findIndex((p) => p.test(m.id)); return i < 0 ? 99 : i; };
    return r(a) - r(b);
  });
  return { live: trier(live, PREF_LIVE).map((m) => m.id), texte: trier(texte, PREF_TEXTE).map((m) => m.id) };
}

async function validerCle() {
  const cle = nettoyerCle($('champ-cle').value);
  const msg = $('msg-cle');
  msg.className = 'message';
  if (!cle) { msg.textContent = 'Colle ta clé dans le champ ci-dessus.'; msg.classList.add('erreur'); return; }
  msg.textContent = 'Vérification…';
  $('btn-valider-cle').disabled = true;
  try {
    const modeles = await listerModeles(cle);
    const choix = choisirModeles(modeles);
    if (!choix.live.length) throw Object.assign(new Error('Clé valide, mais aucun modèle vocal Gemini Live n\'est accessible avec elle.'), { type: 'modele' });
    ecrire('cle', cle);
    ecrire('modeles', choix);
    const r = lire('reglages', {});
    if (!choix.live.includes(r.modeleLive)) r.modeleLive = choix.live[0];
    if (!choix.texte.includes(r.modeleTexte)) r.modeleTexte = choix.texte[0];
    ecrire('reglages', r);
    msg.textContent = '✅ Clé valide et enregistrée.';
    msg.classList.add('ok');
    $('champ-cle').value = '';
    setTimeout(demarrerAppli, 700);
  } catch (e) {
    msg.textContent = (e.type === 'cle' ? 'Clé refusée par Google. Vérifie que tu l\'as copiée en entier.' : e.message)
      + (e.raison ? ` — Réponse de Google : « ${e.raison} »` : '');
    msg.classList.add('erreur');
  } finally {
    $('btn-valider-cle').disabled = false;
  }
}

// ---------- Profil ----------
function remplirProfil() {
  const p = lire('profil', {});
  for (const el of $('form-profil').elements) if (el.name && p[el.name] != null) el.value = p[el.name];
}
function enregistrerProfil(ev) {
  ev.preventDefault();
  const p = Object.fromEntries(new FormData($('form-profil')).entries());
  ecrire('profil', p);
  toast('Profil enregistré', 'info', 2000);
  allerAccueil();
}

// ---------- Sujets ----------
async function chargerSujets() {
  const r = await fetch('sujets.json', { cache: 'no-cache' });
  const d = await r.json();
  etat.sujets = d.sujets;
  etat.themes = d.themes;
  const sel = $('filtre-theme');
  for (const [k, v] of Object.entries(d.themes)) sel.add(new Option(v, k));
}

function tirerSujet() {
  const theme = $('filtre-theme').value;
  const dernier = lire('dernierSujet', null);
  const recents = lire('historique', []).slice(0, 15).map((h) => h.sujetId);
  let pool = etat.sujets.filter((s) => (!theme || s.theme === theme) && s.id !== dernier);
  const frais = pool.filter((s) => !recents.includes(s.id));
  if (frais.length) pool = frais;
  if (!pool.length) { toast('Aucun autre sujet dans ce thème.'); return; }
  const poids = { recent: 3, '2026': 2, classique: 1 };
  const total = pool.reduce((t, s) => t + (poids[s.periode] || 1), 0);
  let x = Math.random() * total;
  const s = pool.find((s) => (x -= poids[s.periode] || 1) < 0) || pool[pool.length - 1];
  ecrire('dernierSujet', s.id);
  montrerSujet(s);
  $('btn-tirer').textContent = '🎲 Tirer un autre sujet';
}

function montrerSujet(s) {
  etat.sujet = s;
  $('sujet-theme').textContent = s.perso ? '✍️ Mon sujet' : (etat.themes[s.theme] || s.theme);
  $('sujet-question').textContent = s.question;
  $('sujet-contexte').textContent = s.contexte;
  $('sujet-verif').hidden = !s.a_verifier;
  $('carte-sujet').hidden = false;
  $('btn-commencer-prepa').hidden = false;
}

// ---------- « Mon sujet » (sujets personnels, sauvegardés sur l'appareil) ----------
const mesSujets = () => lire('mesSujets', []);
const CONTEXTE_PERSO_VIDE = "Aucun contexte fourni : le candidat a choisi lui-même ce sujet. Ne prétends pas connaître de faits précis à son sujet ; interroge-le sur ce qu'il sait.";
const versSujet = (m) => ({ id: m.id, perso: true, theme: 'perso', question: m.question, contexte: m.contexte || CONTEXTE_PERSO_VIDE, sources: m.sources || '', a_verifier: false });

function montrerOnglet(perso) {
  $('onglet-hasard').classList.toggle('actif', !perso);
  $('onglet-perso').classList.toggle('actif', perso);
  $('panneau-hasard').hidden = perso;
  $('panneau-perso').hidden = !perso;
  $('carte-sujet').hidden = true;
  $('btn-commencer-prepa').hidden = true;
  if (perso) rendreMesSujets();
}

function rendreMesSujets() {
  const l = mesSujets();
  $('liste-perso').innerHTML = l.length
    ? l.map((m) => `<li data-id="${esc(m.id)}"><p class="q">${esc(m.question)}</p>${m.contexte ? `<p class="aide">${esc(m.contexte.slice(0, 140))}${m.contexte.length > 140 ? '…' : ''}</p>` : ''}
        <div class="actions"><button type="button" data-act="choisir">Choisir</button><button type="button" data-act="modifier">Modifier</button><button type="button" class="suppr" data-act="supprimer">Supprimer</button></div></li>`).join('')
    : '<li><p class="aide" style="margin:0">Aucun sujet enregistré pour l\'instant.</p></li>';
}

function reinitFormPerso() {
  $('form-perso').reset();
  delete $('form-perso').dataset.edition;
  $('btn-perso-enreg').textContent = '💾 Enregistrer et choisir';
  $('btn-perso-annuler').hidden = true;
}

function enregistrerSujetPerso(ev) {
  ev.preventDefault();
  const question = $('perso-titre').value.trim();
  if (!question) return;
  const contexte = $('perso-contexte').value.trim();
  const sources = $('perso-sources').value.trim();
  const l = mesSujets();
  const idEdition = $('form-perso').dataset.edition;
  let m = idEdition && l.find((x) => x.id === idEdition);
  if (m) { m.question = question; m.contexte = contexte; m.sources = sources; }
  else { m = { id: 'perso-' + Date.now(), question, contexte, sources }; l.unshift(m); }
  ecrire('mesSujets', l);
  reinitFormPerso();
  rendreMesSujets();
  montrerSujet(versSujet(m));
  toast('Sujet enregistré', 'info', 2000);
}

function actionSujetPerso(ev) {
  const b = ev.target.closest('button[data-act]');
  const li = ev.target.closest('li[data-id]');
  if (!b || !li) return;
  const l = mesSujets();
  const m = l.find((x) => x.id === li.dataset.id);
  if (!m) return;
  if (b.dataset.act === 'choisir') { montrerSujet(versSujet(m)); window.scrollTo(0, document.body.scrollHeight); }
  else if (b.dataset.act === 'modifier') {
    $('perso-titre').value = m.question;
    $('perso-contexte').value = m.contexte || '';
    $('perso-sources').value = m.sources || '';
    $('form-perso').dataset.edition = m.id;
    $('btn-perso-enreg').textContent = '💾 Mettre à jour et choisir';
    $('btn-perso-annuler').hidden = false;
    $('perso-titre').focus();
    window.scrollTo(0, 0);
  } else if (b.dataset.act === 'supprimer') {
    if (b.dataset.confirmer) {
      ecrire('mesSujets', l.filter((x) => x.id !== m.id));
      if (etat.sujet?.id === m.id) { $('carte-sujet').hidden = true; $('btn-commencer-prepa').hidden = true; }
      rendreMesSujets();
    } else { b.dataset.confirmer = '1'; b.textContent = '⚠️ Confirmer'; }
  }
}

// ---------- Fiche jury (recherche Google pendant la préparation) ----------
const dateDuJour = () => new Date().toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });

function promptFiche(sujet, avecRecherche = true) {
  return `Tu prépares la fiche confidentielle d'un jury d'oral du concours de gendarmerie. Nous sommes le ${dateDuJour()}. ${avecRecherche
    ? 'Fais une recherche Google sur le sujet ci-dessous pour disposer des faits les plus récents, puis rédige la fiche EN FRANÇAIS, factuelle, sans inventer : si une information est incertaine, dis-le.'
    : 'Tu n\'as PAS accès à Internet : appuie-toi sur tes connaissances, rédige la fiche EN FRANÇAIS, factuelle. N\'invente AUCUN chiffre ni événement récent ; pour tout ce qui a pu changer depuis ta dernière mise à jour, écris « à vérifier » plutôt que d\'affirmer.'}

SUJET : « ${sujet.question} »
${sujet.perso && sujet.contexte && sujet.contexte !== CONTEXTE_PERSO_VIDE ? `CONTEXTE donné par le candidat : ${sujet.contexte}
` : sujet.perso ? '' : `CONTEXTE connu (à vérifier et mettre à jour) : ${sujet.contexte}
`}${sujet.sources ? `SOURCES / FAITS fournis par le candidat (à prendre en compte, à vérifier) : ${sujet.sources}
` : ''}
Format imposé, titres exacts en Markdown (## ), listes à tirets, 900 mots maximum au total :
## Contexte et faits clés à date
## Chiffres importants
## Acteurs et positions en présence
## Arguments pour et contre
## Lien avec le métier de gendarme
## Points qu'un bon candidat devrait aborder
Dans « Chiffres importants », donne la date ou l'année de chaque chiffre. Ne mets pas de liste de sources dans le texte.`;
}

async function appelFiche(modele, sujet, avecRecherche) {
  const ctrl = new AbortController();
  const abandon = setTimeout(() => ctrl.abort(), 90000);
  let r;
  try {
    r = await fetch(`${API}/models/${modele}:generateContent`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleApi() },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: promptFiche(sujet, avecRecherche) }] }],
        ...(avecRecherche ? { tools: [{ google_search: {} }] } : {}),
        generationConfig: { temperature: 0.3 },
      }),
    });
  } catch { throw { type: navigator.onLine ? 'autre' : 'reseau', raison: 'délai dépassé ou réseau' }; }
  finally { clearTimeout(abandon); }
  if (!r.ok) {
    const t = await r.text();
    let raison = ''; try { raison = JSON.parse(t).error?.message || ''; } catch {}
    throw { type: r.status === 429 ? 'quota' : classerErreur(t, r.status), status: r.status, raison };
  }
  const d = await r.json();
  const cand = d.candidates?.[0];
  const texte = (cand?.content?.parts || []).map((x) => x.text || '').join('').trim();
  if (!texte) throw { type: 'autre', raison: 'réponse vide' };
  const vus = new Set();
  const sources = (cand.groundingMetadata?.groundingChunks || []).map((c) => c.web).filter((w) => w?.uri && /^https:\/\//.test(w.uri) && !vus.has(w.uri) && vus.add(w.uri))
    .map((w) => ({ titre: w.title || w.uri, uri: w.uri }));
  return { texte, sources, modele, recherche: avecRecherche, date: new Date().toISOString(), recherches: cand.groundingMetadata?.webSearchQueries || [] };
}

// Recherche Google d'abord ; si elle est refusée (quota de l'offre gratuite, etc.), repli sur une fiche sans recherche.
async function rechercherFiche(sujet) {
  const reglages = lire('reglages', {});
  const candidats = [reglages.modeleTexte, ...(lire('modeles', {}).texte || [])].filter((v, i, a) => v && a.indexOf(v) === i).slice(0, 3);
  let derniere = { type: 'autre' };
  for (const modele of candidats) {
    try { return await appelFiche(modele, sujet, true); }
    catch (e) { derniere = e; if (e.type === 'quota' || e.type === 'cle') break; }
  }
  if (derniere.type !== 'cle' && derniere.type !== 'reseau') {
    for (const modele of candidats) {
      try { const f = await appelFiche(modele, sujet, false); f.causeSansRecherche = derniere.type; return f; }
      catch (e) { if (e.type === 'quota' || e.type === 'cle') break; }
    }
  }
  throw Object.assign(new Error('Recherche indisponible'), derniere);
}

function lancerFiche() {
  const id = Date.now();
  const f = etat.fiche = { id, statut: 'encours', sujetId: etat.sujet.id };
  $('statut-fiche').textContent = '🔎 Le jury se documente sur ton sujet…';
  f.promesse = rechercherFiche(etat.sujet).then((r) => {
    Object.assign(f, r, { statut: 'ok' });
    if (etat.fiche === f) $('statut-fiche').textContent = r.recherche ? '✅ Le jury a préparé son dossier (recherche Google).' : '⚠️ Recherche Google indisponible (quota de l\'offre gratuite) : le jury a préparé son dossier sans recherche, ses infos récentes seront moins sûres.';
  }).catch((e) => {
    f.statut = 'echec'; f.erreur = e;
    if (etat.fiche === f) $('statut-fiche').textContent = '⚠️ ' + messageFiche(e);
  });
}
function messageFiche(e) {
  if (e?.type === 'quota') return 'Recherche Google indisponible (quota atteint) : l\'entretien aura lieu sans la fiche du jury.';
  if (e?.type === 'cle') return 'Recherche Google refusée par ta clé : l\'entretien aura lieu sans la fiche du jury.';
  if (e?.type === 'reseau') return 'Pas de réseau pour la recherche : l\'entretien aura lieu sans la fiche du jury.';
  return 'Recherche Google indisponible : l\'entretien aura lieu sans la fiche du jury.';
}

// Mini rendu Markdown sûr (titres ##, listes -, **gras**) pour la fiche
function mdSimple(t) {
  const inline = (x) => esc(x).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  let html = '', liste = false;
  for (const l of String(t || '').split('\n')) {
    const m = l.match(/^\s*[-*•]\s+(.*)/);
    if (m) { if (!liste) { html += '<ul>'; liste = true; } html += `<li>${inline(m[1])}</li>`; continue; }
    if (liste) { html += '</ul>'; liste = false; }
    const h = l.match(/^#{1,4}\s+(.*)/);
    if (h) html += `<h4>${inline(h[1])}</h4>`;
    else if (l.trim()) html += `<p>${inline(l)}</p>`;
  }
  return html + (liste ? '</ul>' : '');
}

// ---------- Préparation ----------
function lancerMinuteur(duree, elId, surFin, surTick) {
  clearInterval(etat.minuteur);
  const fin = Date.now() + duree * 1000;
  const tick = () => {
    const reste = Math.round((fin - Date.now()) / 1000);
    $(elId).textContent = fmt(reste);
    $(elId).classList.toggle('alerte', reste <= 60);
    surTick?.(duree - reste, reste);
    if (reste <= 0) { clearInterval(etat.minuteur); surFin(); }
  };
  tick();
  etat.minuteur = setInterval(tick, 500);
}

function commencerPrepa() {
  $('prepa-question').textContent = etat.sujet.question;
  lancerFiche(); // en arrière-plan, la fiche n'est PAS montrée au candidat avant le bilan
  $('notes').value = '';
  afficher('prepa', 'Préparation');
  demanderWakeLock();
  lancerMinuteur(DUREE_PREPA, 'chrono-prepa', () => {
    navigator.vibrate?.([300, 150, 300]);
    toast('Temps de préparation écoulé !', 'info');
    finPrepa();
  });
}
function finPrepa() {
  clearInterval(etat.minuteur);
  etat.notes = $('notes').value;
  $('transcription').innerHTML = '';
  $('chrono-entretien').textContent = fmt(dureeEntretien());
  $('debug').hidden = !lire('reglages', {}).debug;
  $('debug').textContent = 'Debug : entretien non démarré';
  $('chrono-entretien').classList.remove('alerte');
  $('etat-entretien').textContent = 'Quand tu es prêt, entre dans la salle.';
  $('btn-demarrer-entretien').hidden = false;
  $('btn-demarrer-entretien').disabled = false;
  $('btn-stop-entretien').hidden = true;
  afficher('entretien', 'Entretien');
  $('btn-retour').hidden = false;
}

// ---------- Entretien ----------
async function instructionsJury() {
  const r = await fetch('jury-prompt.md', { cache: 'no-cache' });
  const base = await r.text();
  const p = lire('profil', {});
  const s = etat.sujet;
  return `${base}

---
## DOSSIER DU CANDIDAT (document posé sur la table : ce n'est PAS ce que le candidat a dit ; ne l'évoque qu'en phase « parcours et motivation », en disant « Je vois dans votre dossier que… »)
- Prénom : ${p.prenom || 'non renseigné'}
- Âge : ${p.age || 'non renseigné'}
- Concours visé : ${p.concours || 'sous-officier de gendarmerie'}
- Parcours : ${p.parcours || 'non renseigné'}
- Passions : ${p.passions || 'non renseigné'}
- Sports : ${p.sports || 'non renseigné'}
- Engagements : ${p.engagements || 'non renseigné'}
- Motivation déclarée : ${p.motivation || 'non renseigné'}

## SUJET TIRÉ AU SORT PAR LE CANDIDAT
Question : « ${s.question} »
Contexte factuel (pour toi, ne le lis pas au candidat) : ${s.contexte}

${s.sources ? `## SOURCES ET FAITS FOURNIS PAR LE CANDIDAT (pour toi, à prendre en compte, ne les lis pas)\n${s.sources}\n\n` : ''}${etat.fiche?.statut === 'ok' ? `## FICHE JURY CONFIDENTIELLE (${etat.fiche.recherche ? `recherche Google du ${new Date(etat.fiche.date).toLocaleDateString('fr-FR')}` : 'ÉTABLIE SANS RECHERCHE, À partir de connaissances possiblement dépassées : ne CORRIGE jamais un fait ou un chiffre récent du candidat avec cette fiche, interroge-le seulement (« Sur quoi vous appuyez-vous ? »)'} ; ne la récite JAMAIS au candidat)
Elle te sert à : (1) repérer ce que le candidat n'a PAS abordé et l'interroger dessus ; (2) corriger poliment une erreur ou un chiffre faux (« Êtes-vous sûr de ce chiffre ? », « Pourtant, il me semble que… ») sans donner la bonne réponse d'emblée ; (3) relancer avec des faits précis. Elle peut contenir des imprécisions : en cas de désaccord, laisse le candidat justifier. Ne cite pas « ma fiche ».
${etat.fiche.texte}

` : ''}## NOTES DE PRÉPARATION DU CANDIDAT (10 minutes)
${etat.notes.trim() || '(aucune note)'}

## DURÉE
${lire('reglages', {}).modeTest ? DEROULE_TEST : "L'entretien dure 20 minutes PLEINES. Tu ne conclus jamais avant qu'une consigne automatique de l'organisation te le demande."}
Les messages commençant par « [CONSIGNE AUTOMATIQUE DE L'ORGANISATION » ne viennent JAMAIS du candidat : ne les lis pas, ne les cite pas, applique-les. Le candidat ne les entend pas.`;}

// Déroulé du mode test (4 minutes) : toutes les phases en accéléré, repérées par échanges et non par horloge
const DEROULE_TEST = `MODE TEST RAPIDE : l'entretien est comprimé à 4 minutes mais passe par TOUTES les phases, dans cet ordre, sans en sauter aucune. Phrases très courtes.
1. Accueil en une phrase, puis « Présentez-vous. » (30 secondes). Écoute, puis UNE relance sur ce qu'il a réellement dit. Ne parle pas du dossier.
2. Annonce le sujet tiré : « Vous avez tiré le sujet suivant… Je vous écoute. » (environ 1 minute d'exposé).
3. Relances serrées sur le sujet (environ 1 minute) : au moins 3 relances sur le même point (« Pourquoi ? », « Concrètement ? », « Un chiffre ? », contradiction polie).
4. UNE question sur le dossier, qui commence obligatoirement par « Je vois dans votre dossier que… » (parcours, sport, engagement ou motivation).
5. UNE mise en situation de terrain, avec UNE complication (« Et si la personne refuse ? »).
6. Conclusion UNIQUEMENT quand une consigne automatique de l'organisation te le demande.
Ne conclus jamais de toi-même.`;

// Retire les repères internes que le jury aurait prononcés par erreur
const nettoyerReplique = (t) => t.replace(/\[[^\]]*\]/g, '').replace(/NOTE INTERNE[^.]*\./gi, '').replace(/\s{2,}/g, ' ').trim();

function afficherTranscription(journal, cible = $('transcription')) {
  cible.innerHTML = journal.map((l) => ({ ...l, texte: nettoyerReplique(l.texte) })).filter((l) => l.texte)
    .map((l) => `<div class="bulle ${l.role}"><b>${l.role === 'jury' ? 'Jury' : 'Vous'}</b>${esc(l.texte)}</div>`).join('');
  cible.scrollTop = cible.scrollHeight;
}

async function demanderWakeLock() {
  try {
    if ('wakeLock' in navigator && !etat.wakeLock) {
      etat.wakeLock = await navigator.wakeLock.request('screen');
      etat.wakeLock.addEventListener('release', () => (etat.wakeLock = null));
    }
  } catch {}
}
function libererWakeLock() { etat.wakeLock?.release().catch(() => {}); etat.wakeLock = null; }

async function demarrerEntretien() {
  if (!navigator.onLine) { toast(MESSAGES_ERREUR.reseau); return; }
  $('btn-demarrer-entretien').disabled = true;
  // Le contexte audio doit être créé/activé pendant le geste de l'utilisateur, avant toute attente (fiche du jury).
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctxAudio = new AC();
  ctxAudio.resume?.().catch(() => {});
  toast('🎧 Pour un meilleur résultat, utilisez des écouteurs.', 'info', 7000);
  const reglages = lire('reglages', {});
  if (etat.fiche?.statut === 'encours') {
    $('etat-entretien').textContent = 'Le jury termine de se documenter…';
    await Promise.race([etat.fiche.promesse, new Promise((r) => setTimeout(r, 75000))]);
  }
  if (etat.fiche?.statut === 'echec') toast('🔎 ' + messageFiche(etat.fiche.erreur), 'info', 8000);
  else if (etat.fiche?.statut === 'encours') toast('🔎 La recherche n\'est pas terminée : l\'entretien démarre sans la fiche du jury.', 'info', 8000);
  const duree = dureeEntretien();
  const reperes = new Set();
  let finDemandee = false;
  const live = new EntretienLive({
    debug: !!reglages.debug,
    onMicroMuet: () => toast('🎙 Le micro ne capte aucun son. Sur Mac : Réglages Système → Confidentialité et sécurité → Micro → active Chrome, puis recharge la page. Sur téléphone : autorise le micro pour ce site.', 'erreur', 15000),
    cle: cleApi(),
    modele: reglages.modeleLive,
    voix: reglages.voix || 'Charon',
    rechercheLive: reglages.rechercheLive !== false && Date.now() - lire('rechercheLiveKO', 0) > 24 * 3600 * 1000,
    onRechercheRefusee: () => ecrire('rechercheLiveKO', Date.now()), // retenu 24 h : on n'essaie plus l'outil à chaque séance
    ctx: ctxAudio,
    sansEcouteurs: reglages.sansEcouteurs !== false, // activé par défaut : micro coupé pendant que le jury parle
    instructions: await instructionsJury(),
    onEtat: (t) => ($('etat-entretien').textContent = t),
    onTexte: (j) => afficherTranscription(j),
    onNiveau: (p) => ($('niveau-micro').style.width = Math.min(100, p * 250) + '%'),
    onErreur: (type) => {
      toast(MESSAGES_ERREUR[type] || MESSAGES_ERREUR.autre);
      if (live.journal.length > 2) terminerEntretien(); else annulerEntretien();
    },
    onTourFini: () => {
      const dernier = [...live.journal].reverse().find((l) => l.role === 'jury');
      if (reperes.has('fin') && dernier && /au revoir|entretien est terminé/i.test(dernier.texte)) live.aDitAuRevoir = true;
      if (finDemandee || live.aDitAuRevoir) { setTimeout(terminerEntretien, 2500); return; }
      // Le jury a conclu trop tôt : l'appli seule décide de la fin, on le relance.
      const ecoule = (Date.now() - (etat.debutEntretien || Date.now())) / 1000;
      if (dernier && !reperes.has('fin') && ecoule < duree - (duree >= 10 * 60 ? 90 : 45) && /au revoir|entretien est terminé|nous allons nous arrêter|merci pour cet échange/i.test(dernier.texte)) {
        live.consigne(`ERREUR : l'entretien n'est PAS terminé (${Math.floor(ecoule / 60)} min écoulées sur ${duree / 60}). Ne conclus pas, ne dis pas au revoir. Reprends sans saluer et pose immédiatement une nouvelle question de la phase en cours ou de la suivante.`);
      }
    },
    onPret: () => {
      $('btn-demarrer-entretien').hidden = true;
      $('btn-stop-entretien').hidden = false;
      $('btn-retour').hidden = true;
      etat.debutEntretien = Date.now();
      etat.dureePrevue = duree;
      const avertFin = duree >= 10 * 60 ? 60 : 30;
      // Aucun message périodique : le jury suit sa structure (instructions système). L'appli n'envoie
      // qu'une consigne de conclusion à l'approche de la fin, quand plus personne ne parle.
      lancerMinuteur(duree, 'chrono-entretien', () => {
        finDemandee = true;
        live.consigne('Le temps est écoulé. Conclus maintenant en une phrase et dis au revoir.');
        if (live.aDitAuRevoir) setTimeout(terminerEntretien, 1500);
        setTimeout(terminerEntretien, 20000); // filet de sécurité
      }, (ecoule) => {
        if (ecoule >= duree - avertFin && !reperes.has('fin')) {
          reperes.add('fin');
          live.consigneQuandCalme('Il reste très peu de temps. Pose ta question finale déstabilisante si ce n\'est pas déjà fait, laisse le candidat conclure en un mot, puis remercie-le et dis au revoir.');
        }
      });
    },
  });
  etat.live = live;
  demarrerDebug(live);
  // Sauvegarde continue : si l'appli se ferme ou plante, la transcription n'est pas perdue.
  clearInterval(etat.sauvegarde);
  etat.sauvegarde = setInterval(() => {
    if (live.journal.length) ecrire('seanceEnCours', construireSeance(live));
  }, 5000);
  try {
    await demanderWakeLock();
    await live.demarrer();
  } catch (e) {
    toast(e.message || MESSAGES_ERREUR.autre);
    annulerEntretien();
  }
}

function demarrerDebug(live) {
  clearInterval(etat.debugTimer);
  if (!lire('reglages', {}).debug) return;
  const el = $('debug');
  el.hidden = false;
  const maj = () => {
    const j = live.journal;
    const nbCand = j.filter((l) => l.role === 'candidat').length;
    const nbJury = j.filter((l) => l.role === 'jury').length;
    const s = live.stats;
    const ok = (b) => (b ? '✅ oui' : '❌ non');
    el.innerHTML = `<b>Debug</b>
      Micro actif : ${ok(live.micActif())} · niveau ${Math.round(s.niveau * 100)} % (max ${Math.round(s.niveauMax * 100)} %)<br>
      Son détecté : ${ok(s.sonDetecte)} · paquets audio envoyés : ${s.paquetsEnvoyes}<br>
      Connexion jury : ${live.prete ? '✅ ouverte' : '⏳ fermée / en cours'} · reconnexions : ${s.reconnexions} · modèle ${esc(live.o.modele)}<br>
      Phrases transcrites du candidat : <b>${nbCand}</b> · réponses du jury : <b>${nbJury}</b>`;
    if (live.arretVolontaire) clearInterval(etat.debugTimer);
  };
  maj();
  etat.debugTimer = setInterval(maj, 500);
}

function annulerEntretien() {
  clearInterval(etat.minuteur);
  clearInterval(etat.debugTimer);
  clearInterval(etat.sauvegarde);
  localStorage.removeItem('og_seanceEnCours');
  etat.live?.arreter();
  etat.live = null;
  libererWakeLock();
  $('btn-demarrer-entretien').hidden = false;
  $('btn-demarrer-entretien').disabled = false;
  $('btn-stop-entretien').hidden = true;
  $('etat-entretien').textContent = 'Entretien non démarré.';
}

function construireSeance(live) {
  return {
    id: etat.debutEntretien || Date.now(),
    date: new Date().toISOString(),
    sujetId: etat.sujet.id,
    theme: etat.sujet.theme,
    question: etat.sujet.question,
    notes: etat.notes,
    // Durée réelle = temps écoulé au chrono (plafonné à la durée prévue)
    dureeSec: Math.min(etat.dureePrevue || DUREE_ENTRETIEN, Math.round((Date.now() - (etat.debutEntretien || Date.now())) / 1000)),
    dureePrevueSec: etat.dureePrevue || DUREE_ENTRETIEN,
    transcription: live.journal.map((l) => ({ ...l, texte: nettoyerReplique(l.texte) })).filter((l) => l.texte),
    reconnexions: live.stats.reconnexions,
    fiche: etat.fiche?.statut === 'ok' && etat.fiche.sujetId === etat.sujet.id ? { texte: etat.fiche.texte, sources: etat.fiche.sources, date: etat.fiche.date, modele: etat.fiche.modele, recherche: etat.fiche.recherche !== false } : null,
    bilan: null,
  };
}

function terminerEntretien() {
  if (!etat.live) return;
  clearInterval(etat.minuteur);
  clearInterval(etat.debugTimer);
  clearInterval(etat.sauvegarde);
  const live = etat.live;
  etat.live = null;
  live.arreter();
  libererWakeLock();
  const seance = construireSeance(live);
  localStorage.removeItem('og_seanceEnCours');
  const h = lire('historique', []);
  h.unshift(seance);
  ecrire('historique', h.slice(0, 60));
  ouvrirBilan(seance.id);
}

// ---------- Bilan ----------
const CRITERES = [
  ['motivation', 'Motivation'],
  ['culture_generale', 'Culture générale'],
  ['expression', 'Faculté d\'expression'],
  ['raisonnement', 'Raisonnement'],
  ['equilibre_emotionnel', 'Équilibre émotionnel'],
];

const SCHEMA_BILAN = {
  type: 'OBJECT',
  properties: {
    ...Object.fromEntries(CRITERES.map(([k]) => [k, { type: 'OBJECT', properties: { note: { type: 'NUMBER' }, commentaire: { type: 'STRING' } }, required: ['note', 'commentaire'] }])),
    note_globale: { type: 'NUMBER' },
    synthese: { type: 'STRING' },
    points_forts: { type: 'ARRAY', items: { type: 'STRING' } },
    points_a_travailler: { type: 'ARRAY', items: { type: 'STRING' } },
    conseils: { type: 'ARRAY', items: { type: 'STRING' } },
    non_aborde: { type: 'ARRAY', items: { type: 'STRING' } },
    oublis_sujet: { type: 'ARRAY', items: { type: 'STRING' } },
    erreurs_imprecisions: { type: 'ARRAY', items: { type: 'OBJECT', properties: { propos: { type: 'STRING' }, correction: { type: 'STRING' } }, required: ['propos', 'correction'] } },
    relances_faibles: { type: 'ARRAY', items: { type: 'OBJECT', properties: { relance: { type: 'STRING' }, pourquoi: { type: 'STRING' } }, required: ['relance', 'pourquoi'] } },
    questions_difficiles: { type: 'ARRAY', items: { type: 'OBJECT', properties: { question: { type: 'STRING' }, pourquoi: { type: 'STRING' } }, required: ['question', 'pourquoi'] } },
  },
  required: [...CRITERES.map(([k]) => k), 'note_globale', 'synthese', 'points_forts', 'points_a_travailler', 'conseils', 'questions_difficiles', 'non_aborde', 'relances_faibles', 'oublis_sujet', 'erreurs_imprecisions'],
};

async function genererBilan(seance) {
  const p = lire('profil', {});
  const transcript = seance.transcription.map((l) => `${l.role === 'jury' ? 'JURY' : 'CANDIDAT'} : ${l.texte.trim()}`).join('\n');
  const prompt = `Tu es un examinateur expérimenté du concours de la gendarmerie nationale. Évalue l'oral d'entraînement ci-dessous de façon honnête, exigeante et bienveillante, en français, en tutoyant le candidat.

Critères officiels, chacun noté sur 20 : motivation, culture générale, faculté d'expression, raisonnement, équilibre émotionnel.
- Base-toi UNIQUEMENT sur ce que le candidat a réellement dit dans la transcription (cite-le brièvement si utile).
- La transcription est automatique : ignore les petites fautes de transcription, ne pénalise pas l'orthographe.
- Si l'entretien a été très court ou interrompu, dis-le dans la synthèse et note ce qui a pu être observé.
- note_globale = moyenne des 5 notes, arrondie à 0,5.
- 3 conseils concrets et actionnables pour la prochaine fois.
- non_aborde : ce que le candidat n'a PAS abordé alors qu'il aurait dû sur le sujet tiré et sur le métier (aspects juridiques, chiffres, acteurs concernés, conséquences pour les gendarmes, avis argumenté, arguments du camp opposé, connaissance de l'institution). 3 à 6 points concrets.
- oublis_sujet : ${seance.fiche ? 'les points de la FICHE JURY ci-dessous (faits clés, chiffres, acteurs, arguments, lien avec le métier) que le candidat n\'a PAS abordés (3 à 8 points précis, avec le fait manquant)' : 'tableau vide (aucune fiche disponible)'}.
- erreurs_imprecisions : ${seance.fiche ? 'les affirmations du candidat fausses ou imprécises par rapport à la FICHE JURY (propos = ce qu\'il a dit, correction = ce que dit la fiche). Ne signale que de vraies divergences ; tableau vide s\'il n\'y en a pas.' : 'tableau vide (aucune fiche disponible)'}.
- relances_faibles : les relances du jury (« Pourquoi ? », « Concrètement ? », contradictions, mises en situation) où le candidat a été le moins solide : cite la relance et explique en quoi la réponse était fragile.
- questions_difficiles : les questions du jury où il a été le moins à l'aise (hésitations, réponses vagues, erreurs), avec pourquoi.

Concours visé : ${p.concours || 'sous-officier'}
Sujet tiré : « ${seance.question} »
Notes de préparation : ${seance.notes || '(aucune)'}
Durée réelle de l'entretien : ${fmt(seance.dureeSec)} (minutes:secondes) sur 20 minutes à l'épreuve réelle.
${seance.dureeSec < SEUIL_COURT ? "ENTRETIEN COURT : ce bilan est indicatif. Évalue uniquement ce qui a pu être observé, sans pénaliser la brièveté de l'entretien lui-même ; commence la synthèse par « Entretien court, bilan indicatif. »" : ''}
${seance.transcription.some((l) => l.role === 'candidat') ? '' : "ATTENTION : aucune parole du candidat n'a été transcrite (problème de micro probable). Dis-le clairement dans la synthèse et mets des notes de 0 en expliquant qu'elles ne sont pas significatives."}

${seance.fiche ? `FICHE JURY (${seance.fiche.recherche !== false ? `référence factuelle issue d'une recherche Google, ${new Date(seance.fiche.date).toLocaleDateString('fr-FR')}` : 'établie SANS recherche, possiblement dépassée : ne signale une erreur que si elle est certaine et ancienne'}) :\n${seance.fiche.texte}\n\n` : ''}TRANSCRIPTION :\n${transcript || '(vide)'}`;

  const reglages = lire('reglages', {});
  const candidats = [reglages.modeleTexte, ...(lire('modeles', {}).texte || [])].filter((v, i, a) => v && a.indexOf(v) === i).slice(0, 4);
  let derniere;
  for (const modele of candidats) {
    let r;
    try {
      r = await fetch(`${API}/models/${modele}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cleApi() },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMA_BILAN, temperature: 0.4 },
        }),
      });
    } catch { throw Object.assign(new Error(MESSAGES_ERREUR.reseau), { type: 'reseau' }); }
    if (r.ok) {
      const d = await r.json();
      const txt = d.candidates?.[0]?.content?.parts?.map((x) => x.text || '').join('') || '';
      try { return JSON.parse(txt); } catch { derniere = { type: 'autre' }; continue; }
    }
    const t = await r.text();
    derniere = { type: r.status === 429 ? 'quota' : classerErreur(t, r.status), status: r.status };
    if (derniere.type === 'cle') break;
  }
  throw Object.assign(new Error(MESSAGES_ERREUR[derniere?.type] || MESSAGES_ERREUR.autre), derniere);
}

function rendreBilan(seance) {
  const b = seance.bilan;
  const li = (arr) => `<ul>${(arr || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
  const court = seance.dureeSec < SEUIL_COURT;
  $('bilan-contenu').innerHTML = `
    ${court ? `<div class="bandeau">⏱ Entretien court (${esc(fmt(seance.dureeSec))}), bilan indicatif.</div>` : ''}
    <div class="bloc"><p class="aide">${esc(new Date(seance.date).toLocaleString('fr-FR'))} · ${esc(fmt(seance.dureeSec))}</p>
      <h3>${esc(seance.question)}</h3></div>
    <p class="note-globale">${esc(b.note_globale)}/20</p>
    <p class="aide" style="text-align:center">Notes indicatives générées par IA sur les 5 critères de l'épreuve, pas la grille officielle du jury.</p>
    <div class="bloc"><p style="margin:0">${esc(b.synthese)}</p></div>
    <div class="bloc"><h3>Notes par critère</h3><div class="notes-grille">
      ${CRITERES.map(([k, nom]) => `<span>${nom}</span><strong>${esc(b[k]?.note)}/20</strong>
        <div class="barre"><span style="width:${Math.max(0, Math.min(100, (b[k]?.note || 0) * 5))}%"></span></div>
        <span class="aide" style="grid-column:1/-1;margin-bottom:8px">${esc(b[k]?.commentaire)}</span>`).join('')}
    </div></div>
    <div class="bloc"><h3>👍 Points forts</h3>${li(b.points_forts)}</div>
    <div class="bloc"><h3>🛠 Points à travailler</h3>${li(b.points_a_travailler)}</div>
    <div class="bloc"><h3>🎯 3 conseils concrets</h3>${li(b.conseils)}</div>
    ${b.non_aborde?.length ? `<div class="bloc"><h3>🕳 Ce que vous n'avez pas abordé</h3>${li(b.non_aborde)}</div>` : ''}
    ${b.relances_faibles?.length ? `<div class="bloc"><h3>🔍 Les relances où vous avez été le moins solide</h3><ul>${b.relances_faibles.map((q) => `<li><strong>${esc(q.relance)}</strong><br>${esc(q.pourquoi)}</li>`).join('')}</ul></div>` : ''}
    ${b.oublis_sujet?.length ? `<div class="bloc"><h3>📌 Ce que vous avez oublié sur le sujet</h3>${li(b.oublis_sujet)}</div>` : ''}
    ${b.erreurs_imprecisions?.length ? `<div class="bloc"><h3>⚠️ Erreurs ou imprécisions</h3><ul>${b.erreurs_imprecisions.map((q) => `<li><strong>${esc(q.propos)}</strong><br>${esc(q.correction)}</li>`).join('')}</ul></div>` : ''}
    <div class="bloc"><h3>😬 Où tu as été le moins à l'aise</h3><ul>${(b.questions_difficiles || []).map((q) => `<li><strong>${esc(q.question)}</strong><br>${esc(q.pourquoi)}</li>`).join('')}</ul></div>
    ${seance.fiche ? `<div class="bloc fiche"><h3>🔎 Fiche du jury sur le sujet</h3>
      <p class="aide">${seance.fiche.recherche !== false ? `Recherche Google du ${esc(new Date(seance.fiche.date).toLocaleDateString('fr-FR'))}, générée par IA` : '⚠️ Fiche établie SANS recherche Google (quota indisponible), générée par IA'} : à recouper avec des sources fiables.</p>
      ${mdSimple(seance.fiche.texte)}
      ${seance.fiche.sources?.length ? `<h4>Sources</h4><ul>${seance.fiche.sources.filter((x) => /^https:\/\//.test(x.uri)).map((x) => `<li><a href="${esc(x.uri)}" target="_blank" rel="noopener noreferrer">${esc(x.titre)}</a></li>`).join('')}</ul>` : ''}</div>`
      : '<p class="aide">Pas de fiche du jury pour cet entretien (recherche indisponible).</p>'}`;
}

async function ouvrirBilan(id) {
  const h = lire('historique', []);
  const seance = h.find((x) => x.id === id);
  if (!seance) return allerAccueil();
  etat.seanceBilan = id;
  afficher('bilan', 'Bilan');
  $('bilan-transcription').hidden = true;
  afficherTranscription(seance.transcription, $('bilan-transcription'));
  $('btn-reessayer-bilan').hidden = true;
  if (seance.bilan) return rendreBilan(seance);
  $('bilan-contenu').innerHTML = '<div class="bloc"><h3>⏳ Le jury délibère…</h3><p class="aide">Analyse de ta transcription (20 à 40 secondes).</p></div>';
  try {
    seance.bilan = await genererBilan(seance);
    const h2 = lire('historique', []);
    const i = h2.findIndex((x) => x.id === id);
    if (i >= 0) { h2[i].bilan = seance.bilan; ecrire('historique', h2); }
    if (etat.seanceBilan === id) rendreBilan(seance);
  } catch (e) {
    $('bilan-contenu').innerHTML = `<div class="bloc"><h3>Bilan indisponible</h3><p>${esc(e.message)}</p><p class="aide">La transcription est sauvegardée : tu pourras relancer le bilan plus tard depuis l'historique.</p></div>`;
    $('btn-reessayer-bilan').hidden = false;
  }
}

// ---------- Historique ----------
function afficherHistorique() {
  const h = lire('historique', []);
  afficher('historique', 'Historique');
  const notes = h.filter((s) => s.bilan).map((s) => s.bilan.note_globale).reverse();
  if (notes.length >= 2) {
    const W = 320, H = 140, pad = 24;
    const x = (i) => pad + (i * (W - 2 * pad)) / (notes.length - 1);
    const y = (n) => H - pad - (n / 20) * (H - 2 * pad);
    const pts = notes.map((n, i) => `${x(i)},${y(n)}`).join(' ');
    $('graphique').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Progression des notes">
      <line x1="${pad}" x2="${W - pad}" y1="${y(10)}" y2="${y(10)}" stroke="#c4cbd8" stroke-dasharray="4"/>
      <text x="2" y="${y(10) + 4}" font-size="10" fill="#5a6475">10</text>
      <text x="2" y="${y(20) + 4}" font-size="10" fill="#5a6475">20</text>
      <polyline points="${pts}" fill="none" stroke="#0b1f3a" stroke-width="3"/>
      ${notes.map((n, i) => `<circle cx="${x(i)}" cy="${y(n)}" r="4" fill="#c9a227"/>`).join('')}
    </svg>`;
  } else $('graphique').innerHTML = '';
  $('liste-historique').innerHTML = h.length
    ? h.map((s) => `<li data-id="${s.id}"><span class="note">${s.bilan ? esc(s.bilan.note_globale) + '/20' : '—'}</span>
        <span class="date">${esc(new Date(s.date).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }))}</span><br>
        ${esc(s.question)}</li>`).join('')
    : '<p class="aide">Aucun entraînement pour l\'instant.</p>';
}

// ---------- Réglages ----------
function afficherReglages() {
  const r = lire('reglages', {});
  const m = lire('modeles', { live: [], texte: [] });
  const remplir = (sel, liste, val) => {
    sel.innerHTML = '';
    for (const id of liste) sel.add(new Option(id, id, false, id === val));
  };
  remplir($('choix-modele-live'), m.live, r.modeleLive);
  remplir($('choix-modele-texte'), m.texte, r.modeleTexte);
  $('choix-voix').value = r.voix || 'Charon';
  $('mode-test').checked = !!r.modeTest;
  $('sans-ecouteurs').checked = r.sansEcouteurs !== false;
  $('recherche-live').checked = r.rechercheLive !== false;
  $('mode-debug').checked = !!r.debug;
  $('version').textContent = `Version ${VERSION}`;
  afficher('reglages', 'Réglages');
}
function majReglage(cle, val) { const r = lire('reglages', {}); r[cle] = val; ecrire('reglages', r); }

// ---------- Navigation ----------
function allerAccueil() {
  const p = lire('profil', {});
  $('bonjour').textContent = p.prenom ? `Bonjour ${p.prenom} 👋` : 'Bonjour 👋';
  $('version-accueil').textContent = `Jury Blanc v${VERSION}`;
  $('bandeau-test').hidden = !lire('reglages', {}).modeTest;
  afficher('accueil');
}

function recupererSeanceInterrompue() {
  const s = lire('seanceEnCours', null);
  if (!s) return;
  localStorage.removeItem('og_seanceEnCours');
  const h = lire('historique', []);
  if (!h.some((x) => x.id === s.id)) {
    h.unshift(s);
    ecrire('historique', h.slice(0, 60));
    toast('Un entretien interrompu a été récupéré dans l\'historique : tu peux y voir sa transcription et son bilan.', 'info', 8000);
  }
}

function demarrerAppli() {
  recupererSeanceInterrompue();
  if (!lire('cle')) return afficher('cle', 'Clé API');
  if (!lire('profil')) { remplirProfil(); afficher('profil', 'Mon profil'); $('btn-retour').hidden = true; return; }
  allerAccueil();
}

function brancher() {
  $('btn-valider-cle').onclick = validerCle;
  $('champ-cle').onkeydown = (e) => { if (e.key === 'Enter') validerCle(); }; // pas de « return false » : ça bloquerait la saisie sur ordinateur
  $('form-profil').onsubmit = enregistrerProfil;
  $('btn-nouvelle').onclick = () => {
    $('btn-tirer').textContent = '🎲 Tirer un sujet';
    montrerOnglet(false);
    reinitFormPerso();
    afficher('tirage', 'Choix du sujet');
  };
  $('onglet-hasard').onclick = () => montrerOnglet(false);
  $('onglet-perso').onclick = () => montrerOnglet(true);
  $('form-perso').onsubmit = enregistrerSujetPerso;
  $('btn-perso-annuler').onclick = reinitFormPerso;
  $('liste-perso').onclick = actionSujetPerso;
  $('lien-test').onclick = (e) => { e.preventDefault(); afficherReglages(); };
  $('btn-tirer').onclick = tirerSujet;
  $('btn-commencer-prepa').onclick = commencerPrepa;
  $('btn-fin-prepa').onclick = finPrepa;
  $('btn-demarrer-entretien').onclick = demarrerEntretien;
  $('btn-stop-entretien').onclick = terminerEntretien;
  $('btn-historique').onclick = afficherHistorique;
  $('btn-profil').onclick = () => { remplirProfil(); afficher('profil', 'Mon profil'); };
  $('btn-retour-accueil').onclick = allerAccueil;
  $('btn-voir-transcription').onclick = () => ($('bilan-transcription').hidden = !$('bilan-transcription').hidden);
  $('btn-reessayer-bilan').onclick = () => ouvrirBilan(etat.seanceBilan);
  $('liste-historique').onclick = (e) => { const li = e.target.closest('li[data-id]'); if (li) ouvrirBilan(Number(li.dataset.id)); };
  $('btn-reglages').onclick = afficherReglages;
  $('btn-retour').onclick = () => {
    clearInterval(etat.minuteur);
    if (etat.live) annulerEntretien();
    libererWakeLock();
    allerAccueil();
  };
  $('btn-changer-cle').onclick = () => { $('msg-cle').textContent = ''; afficher('cle', 'Changer de clé'); $('btn-retour').hidden = !lire('cle'); };
  $('btn-modif-profil').onclick = () => { remplirProfil(); afficher('profil', 'Mon profil'); };
  $('choix-voix').onchange = (e) => majReglage('voix', e.target.value);
  $('mode-test').onchange = (e) => majReglage('modeTest', e.target.checked);
  $('sans-ecouteurs').onchange = (e) => majReglage('sansEcouteurs', e.target.checked);
  $('recherche-live').onchange = (e) => majReglage('rechercheLive', e.target.checked);
  $('mode-debug').onchange = (e) => majReglage('debug', e.target.checked);
  $('choix-modele-live').onchange = (e) => majReglage('modeleLive', e.target.value);
  $('choix-modele-texte').onchange = (e) => majReglage('modeleTexte', e.target.value);
  $('btn-effacer-historique').onclick = () => {
    const b = $('btn-effacer-historique');
    if (b.dataset.confirmer) { ecrire('historique', []); delete b.dataset.confirmer; b.textContent = '🗑 Effacer l\'historique'; toast('Historique effacé', 'info', 2000); }
    else { b.dataset.confirmer = '1'; b.textContent = '⚠️ Appuie encore pour confirmer'; }
  };
  // Le Wake Lock saute quand l'appli passe en arrière-plan : on le redemande au retour.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && ['prepa', 'entretien'].includes(etat.ecran)) demanderWakeLock();
  });
  window.addEventListener('offline', () => etat.live && toast('Connexion perdue… tentative de reprise.', 'info'));
}

// ---------- Démarrage ----------
brancher();
chargerSujets().catch(() => toast('Impossible de charger la liste des sujets.'));
demarrerAppli();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
window.__og = { etat, lire, ecrire, tirerSujet, choisirModeles, rechercherFiche, mdSimple }; // pour les tests
