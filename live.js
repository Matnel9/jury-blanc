// Client Gemini Live (WebSocket) : micro → Gemini, voix du jury → haut-parleur.
// Gère la reprise de session (connexions limitées à ~10 min) et la compression de contexte.

const WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

function b64FromBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function bufferFromB64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out.buffer;
}

export function classerErreur(texte = '', code = 0) {
  const t = String(texte).toLowerCase();
  if (/quota|resource_exhausted|rate limit|exceeded|429/.test(t)) return 'quota';
  if (/api key|api_key|permission|unauthenticated|forbidden|referer|referrer|blocked|403|401/.test(t)) return 'cle';
  if (/not found|not supported|unsupported|is not found for api version/.test(t)) return 'modele';
  if (code === 1006 && !navigator.onLine) return 'reseau';
  return 'autre';
}

export const MESSAGES_ERREUR = {
  quota: 'Quota du jour atteint, réessaie demain.',
  cle: 'Clé API refusée. Vérifie-la dans les réglages (⚙ → Changer de clé).',
  reseau: 'Pas de connexion internet. Vérifie le réseau et réessaie.',
  micro: 'Micro bloqué. Autorise le micro pour ce site dans les réglages du navigateur, puis réessaie.',
  modele: 'Ce modèle vocal n\'est pas disponible avec ta clé. Choisis-en un autre dans les réglages.',
  autre: 'La connexion avec le jury a échoué. Réessaie dans un instant.',
};

export class EntretienLive {
  constructor(opts) {
    this.o = opts; // { cle, modele, voix, instructions, onEtat, onTexte, onNiveau, onErreur, onFin, onPret }
    this.ws = null;
    this.handle = null;
    this.prete = false;          // setupComplete reçu sur la connexion courante
    this.dejaDemarre = false;    // au moins une connexion réussie
    this.arretVolontaire = false;
    this.tentatives = 0;
    this.compat = 0;             // 0 = config complète (avec recherche Google), 1 = sans recherche, 2 = sans languageCode, 3 = sans voix
    this.sources = new Set();
    this.prochainSon = 0;
    this.journal = [];           // [{role:'jury'|'candidat', texte}]
    this.dernierRole = null;
    this.juryParle = false;
    // Statistiques pour l'indicateur de debug
    this.stats = { paquetsEnvoyes: 0, niveau: 0, niveauMax: 0, sonDetecte: false, debutMicro: 0, reconnexions: 0 };
    this.tampon = [];            // audio du candidat capté pendant une reconnexion (max ~8 s)
    this.repriseSansHandle = false;
  }

  micActif() {
    const t = this.stream?.getAudioTracks()[0];
    return !!t && t.readyState === 'live' && t.enabled && !t.muted;
  }

  // ---------- Audio ----------
  async initAudio() {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (e) {
      const err = new Error(MESSAGES_ERREUR.micro);
      err.type = 'micro';
      throw err;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = this.o.ctx || new AC(); // contexte créé dès le clic (sinon le navigateur le laisse suspendu)
    if (this.ctx.state === 'suspended') await Promise.race([this.ctx.resume(), new Promise((r) => setTimeout(r, 2000))]); // ne jamais rester bloqué si le navigateur refuse
    await this.ctx.audioWorklet.addModule('micro-worklet.js');
    this.srcMicro = this.ctx.createMediaStreamSource(this.stream);
    this.worklet = new AudioWorkletNode(this.ctx, 'micro-processor');
    const muet = this.ctx.createGain();
    muet.gain.value = 0;
    this.srcMicro.connect(this.worklet).connect(muet).connect(this.ctx.destination);
    this.stats.debutMicro = Date.now();
    this.worklet.port.onmessage = (ev) => {
      const pic = ev.data.peak;
      this.o.onNiveau?.(pic);
      this.stats.niveau = pic;
      this.stats.niveauMax = Math.max(this.stats.niveauMax, pic);
      if (pic > 0.02) this.stats.sonDetecte = true;
      // Sans écouteurs : on n'envoie rien tant que le jury parle (sinon il s'entend lui-même via le micro).
      if (this.o.sansEcouteurs && this.juryEcoute()) return;
      const morceau = b64FromBuffer(ev.data.pcm);
      if (this.prete && this.ws?.readyState === WebSocket.OPEN) {
        this.envoyerAudio(morceau);
      } else if (this.dejaDemarre && !this.arretVolontaire) {
        // Reconnexion en cours : on garde ce que dit le candidat pour l'envoyer ensuite.
        this.tampon.push(morceau);
        if (this.tampon.length > 80) this.tampon.shift();
      }
    };
    // Alerte si le micro ne capte rien (ex. : Chrome non autorisé dans les réglages de macOS → micro muet)
    this.verifSilence = setTimeout(() => {
      if (!this.arretVolontaire && !this.stats.sonDetecte) this.o.onMicroMuet?.();
    }, 15000);
    this.gainSortie = this.ctx.createGain();
    this.gainSortie.connect(this.ctx.destination);
  }

  // Vrai tant que de l'audio du jury est en cours de lecture (+ 0,5 s de traîne pour l'écho de la pièce)
  juryEcoute() {
    return this.juryParle || (!!this.ctx && this.prochainSon > 0 && this.ctx.currentTime < this.prochainSon + 0.5);
  }

  jouer(b64) {
    const pcm = new Int16Array(bufferFromB64(b64));
    if (!pcm.length) return;
    const buf = this.ctx.createBuffer(1, pcm.length, 24000);
    const d = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) d[i] = pcm[i] / 32768;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gainSortie);
    const t = Math.max(this.ctx.currentTime + 0.03, this.prochainSon);
    src.start(t);
    this.prochainSon = t + buf.duration;
    this.sources.add(src);
    this.majParole(true);
    src.onended = () => {
      this.sources.delete(src);
      if (!this.sources.size) this.majParole(false);
    };
  }

  couperSon() {
    for (const s of this.sources) { try { s.stop(); } catch {} }
    this.sources.clear();
    this.prochainSon = 0;
    this.majParole(false);
  }

  majParole(v) {
    if (this.juryParle === v) return;
    this.juryParle = v;
    this.o.onEtat?.(v ? 'Le jury parle…' : 'À vous…');
  }

  // ---------- WebSocket ----------
  async demarrer() {
    await this.initAudio();
    this.connecter();
  }

  configSetup() {
    const gen = { responseModalities: ['AUDIO'] };
    if (this.compat < 3) {
      gen.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.o.voix || 'Charon' } } };
      if (this.compat < 2) gen.speechConfig.languageCode = 'fr-FR';
    }
    let instructions = this.o.instructions;
    this.repriseSansHandle = !this.handle && this.dejaDemarre;
    if (this.repriseSansHandle && this.journal.length) {
      // Reprise impossible : on redonne l'historique pour continuer sans recommencer.
      instructions += '\n\n## ENTRETIEN DÉJÀ EN COURS (la connexion a été coupée)\nVoici la transcription jusqu\'ici. Reprends exactement là où vous en étiez, sans saluer à nouveau :\n'
        + this.journal.map((l) => `${l.role === 'jury' ? 'JURY' : 'CANDIDAT'} : ${l.texte}`).join('\n');
    }
    const setup = {
      model: 'models/' + this.o.modele,
      // Recherche Google côté serveur : le jury peut vérifier un fait précis (utilisée rarement, voir jury-prompt.md)
      ...(this.o.rechercheLive && this.compat < 1 ? { tools: [{ googleSearch: {} }] } : {}),
      generationConfig: gen,
      systemInstruction: { parts: [{ text: instructions }] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: this.handle ? { handle: this.handle } : {},
      realtimeInputConfig: {
        automaticActivityDetection: { endOfSpeechSensitivity: 'END_SENSITIVITY_LOW', silenceDurationMs: 900 },
      },
    };
    return { setup };
  }

  connecter() {
    this.prete = false;
    this.o.onEtat?.(this.dejaDemarre ? 'Reconnexion…' : 'Connexion au jury…');
    const ws = new WebSocket(`${WS_URL}?key=${encodeURIComponent(this.o.cle)}`);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify(this.configSetup()));
    ws.onmessage = async (ev) => {
      const brut = ev.data instanceof Blob ? await ev.data.text() : ev.data;
      let msg;
      try { msg = JSON.parse(brut); } catch { return; }
      if (ws === this.ws) this.recevoir(msg);
    };
    ws.onclose = (ev) => { if (ws === this.ws) this.surFermeture(ev); };
  }

  envoyer(obj) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  envoyerAudio(b64) {
    this.envoyer({ realtimeInput: { audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } } });
    this.stats.paquetsEnvoyes++;
  }

  envoyerTexte(texte) {
    this.envoyer({ realtimeInput: { text: texte } });
  }

  // L'API Live n'a pas de canal « système » en cours de séance : tout texte est un tour « utilisateur ».
  // On l'étiquette donc sans ambiguïté, et on ne s'en sert que pour les événements indispensables.
  consigne(texte) {
    this.envoyerTexte(`[CONSIGNE AUTOMATIQUE DE L'ORGANISATION — ce n'est PAS le candidat qui parle. Ne la lis pas, ne la cite pas, n'y fais pas allusion.] ${texte}`);
  }

  // Envoie la consigne quand plus personne ne parle (jury muet, candidat silencieux depuis 1,5 s),
  // au plus tard après maxMs, pour ne jamais couper la parole ni se faire passer pour le candidat.
  consigneQuandCalme(texte, maxMs = 15000) {
    const debut = Date.now();
    const essai = () => {
      if (this.arretVolontaire) return;
      const calme = !this.juryEcoute() && Date.now() - (this.derniereParoleCandidat || 0) > 1500;
      if (calme || Date.now() - debut > maxMs) this.consigne(texte); else setTimeout(essai, 400);
    };
    essai();
  }

  recevoir(m) {
    if (m.setupComplete) {
      const premiere = !this.dejaDemarre;
      this.prete = true;
      this.tentatives = 0;
      this.dejaDemarre = true;
      this.o.onEtat?.('À vous…');
      if (premiere) {
        this.o.onPret?.();
        this.consigne('Le candidat entre dans la salle et s\'assoit. Commence l\'entretien par l\'accueil.');
      } else {
        this.stats.reconnexions++;
        if (this.repriseSansHandle) {
          this.consigne('La liaison a été brièvement coupée. Reprends exactement là où vous en étiez, sans saluer à nouveau ; si ta dernière question est restée sans réponse, repose-la brièvement.');
        }
        const t = this.tampon; this.tampon = [];
        for (const m of t) this.envoyerAudio(m);
      }
      return;
    }
    if (m.sessionResumptionUpdate) {
      const u = m.sessionResumptionUpdate;
      if (u.resumable && u.newHandle) this.handle = u.newHandle;
    }
    if (m.goAway) {
      // Le serveur va fermer cette connexion (durée max ~10 min) : on bascule sur une nouvelle
      // connexion avec le handle de reprise, de préférence quand le jury a fini sa phrase.
      const reste = parseFloat(m.goAway.timeLeft) || 5;
      this.basculementPrevu = true;
      clearTimeout(this.minuteurBascule);
      this.minuteurBascule = setTimeout(() => this.basculer(), Math.max(0, (reste - 1.5) * 1000));
      if (!this.juryParle) this.basculer();
      return;
    }
    const sc = m.serverContent;
    if (sc) {
      if (sc.interrupted) this.couperSon();
      for (const p of sc.modelTurn?.parts || []) {
        if (p.inlineData?.data) this.jouer(p.inlineData.data);
      }
      if (this.o.debug) console.debug('[live]', Object.keys(sc).join(','), sc.inputTranscription?.text || '');
      if (sc.inputTranscription?.text) { this.derniereParoleCandidat = Date.now(); this.ajouterTexte('candidat', sc.inputTranscription.text); }
      if (sc.outputTranscription?.text) this.ajouterTexte('jury', sc.outputTranscription.text);
      if (sc.turnComplete || sc.interrupted) this.dernierRole = null; // prochaine réplique = nouvelle bulle
      if (sc.turnComplete) {
        this.o.onTourFini?.();
        if (this.basculementPrevu) this.basculer();
      }
    }
  }

  ajouterTexte(role, morceau) {
    if (this.dernierRole === role && this.journal.length) {
      this.journal[this.journal.length - 1].texte += morceau;
    } else {
      this.journal.push({ role, texte: morceau.trimStart() });
      this.dernierRole = role;
    }
    this.o.onTexte?.(this.journal);
  }

  basculer() {
    if (!this.basculementPrevu || this.arretVolontaire) return;
    this.basculementPrevu = false;
    clearTimeout(this.minuteurBascule);
    const ancien = this.ws;
    this.ws = null;
    this.prete = false;
    try { ancien?.close(1000, 'goAway'); } catch {}
    this.connecter();
  }

  surFermeture(ev) {
    this.prete = false;
    if (this.arretVolontaire) return;
    const type = classerErreur(ev.reason, ev.code);
    // L'outil de recherche Google n'est pas accessible avec toutes les clés (ex. offre gratuite : refus « quota »
    // dès l'ouverture, ou en plein entretien dès que le jury lance une recherche) : on repart SANS l'outil
    // plutôt que de perdre l'entretien.
    if ((type === 'quota' || type === 'autre') && this.o.rechercheLive && this.compat < 1 && navigator.onLine) {
      this.compat = 1;
      this.o.onRechercheRefusee?.();
      if (this.dejaDemarre) this.o.onEtat?.('Reprise…');
      this.connecter();
      return;
    }
    if (!this.dejaDemarre) {
      // Échec au premier setup : on essaie une config plus simple si l'erreur ne vient pas de la clé/quota.
      if ((type === 'autre' || ev.code === 1007) && this.compat < 3 && navigator.onLine) {
        this.compat++;
        this.connecter();
        return;
      }
      this.arreter();
      this.o.onErreur?.(type === 'autre' && !navigator.onLine ? 'reseau' : type, ev.reason);
      return;
    }
    if (type === 'quota' || type === 'cle') {
      this.arreter();
      this.o.onErreur?.(type, ev.reason);
      return;
    }
    // Coupure en cours d'entretien : on tente de reprendre la session.
    if (!navigator.onLine) {
      // Pas de réseau : on attend son retour (jusqu'à 2 min) avant de reprendre.
      this.o.onEtat?.('Réseau perdu… reprise dès son retour');
      const reprise = () => { clearTimeout(abandon); if (!this.arretVolontaire) this.connecter(); };
      const abandon = setTimeout(() => {
        window.removeEventListener('online', reprise);
        if (!this.arretVolontaire) { this.arreter(); this.o.onErreur?.('reseau'); }
      }, 120000);
      window.addEventListener('online', reprise, { once: true });
      return;
    }
    if (++this.tentatives > 8) {
      this.arreter();
      this.o.onErreur?.(navigator.onLine ? 'autre' : 'reseau', ev.reason);
      return;
    }
    if (this.tentatives > 2) this.handle = null; // handle peut-être expiré : reprise avec l'historique
    this.o.onEtat?.('Connexion perdue, reprise…');
    setTimeout(() => !this.arretVolontaire && this.connecter(), Math.min(1000 * this.tentatives, 5000));
  }

  arreter() {
    this.arretVolontaire = true;
    this.prete = false;
    clearTimeout(this.verifSilence);
    clearTimeout(this.minuteurBascule);
    try { this.ws?.close(1000, 'fin'); } catch {}
    this.ws = null;
    this.couperSon();
    try { this.worklet?.disconnect(); this.srcMicro?.disconnect(); } catch {}
    this.stream?.getTracks().forEach((t) => t.stop());
    try { this.ctx?.close(); } catch {}
  }
}
