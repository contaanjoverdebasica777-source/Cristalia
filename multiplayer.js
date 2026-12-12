// Multiplayer do Cristalia: outros jogadores, nomes, chat e monstros compartilhados.
// Carregado depois do script do jogo e usa as variáveis dele (h, g, dados, heroi...).
(() => {
  if (!location.protocol.startsWith('http')) return; // aberto como arquivo: joga offline
  const ENVIO_MS = 50;        // até 20 atualizações por segundo, só quando algo muda
  const VIVO_MS = 2000;       // sinal de "continuo aqui" quando parado
  const SUMIR_MS = 8000;
  const outros = new Map();
  let ws = null, papel = null, espera = 500, assinatura = '', ultimo = '', enviadoEm = 0, ping = null, online = 0;

  // camada em alta resolução para os nomes ficarem nítidos
  const tag = document.createElement('canvas'), tg = tag.getContext('2d');
  tag.id = 'nomes';
  tag.style.cssText = 'pointer-events:none;image-rendering:auto';
  document.getElementById('arte').after(tag);
  const medir = () => {
    const d = window.devicePixelRatio || 1;
    tag.width = Math.round(innerWidth * d); tag.height = Math.round(innerHeight * d);
    tg.setTransform(d, 0, 0, d, 0, 0);
  };
  addEventListener('resize', medir); medir();

  const meuPersonagem = () => dados.lista[dados.atual];
  const meuVisual = p => [p.cabelo, p.olhos, p.pele, p.capa, p.roupa].map(v => v | 0);
  const meuEstado = () => [
    Math.round(h.x * 10) / 10, Math.round(h.y * 10) / 10,
    Math.round(h.dx * 100) / 100, Math.round(h.dy * 100) / 100,
    h.anda ? 1 : 0, Math.max(0, h.atk | 0), h.dur | 0, h.combo | 0, Math.max(0, h.rol | 0),
    h.arma, h.montado ? 1 : 0, h.eq.armadura ? 1 : 0, h.morte ? 1 : 0, h.furia > 0 ? 1 : 0, h.kl | 0
  ];
  const manda = m => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

  function conectar() {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onopen = () => { espera = 500; assinatura = ''; manda({ t: 'p', h: performance.now() }); };
    ws.onmessage = e => receber(JSON.parse(e.data));
    ws.onclose = () => { outros.clear(); papel = null; ping = null; setTimeout(conectar, espera); espera = Math.min(8000, espera * 2); };
  }

  // Gera os sprites de outro jogador sem mexer nos do jogador local.
  function arte(l) {
    const paleta = { ...PAL }, s = sprites, p = poses;
    vestir({ cabelo: l[0], olhos: l[1], pele: l[2], capa: l[3], roupa: l[4] });
    const r = { pal: { ...PAL }, sprites, poses };
    Object.assign(PAL, paleta); sprites = s; poses = p;
    return r;
  }

  function aplicar(o, s) {
    if (!s) return;
    const agora = performance.now(), [x, y, dx, dy, anda, atk, dur, combo, rol, arma, montado, armadura, morte, furia, kl] = s;
    const dt = agora - o.em;
    if (o.h && dt > 0 && dt < 250) { o.vx = (x - o.tx) / dt; o.vy = (y - o.ty) / dt; } else { o.vx = o.vy = 0; }
    if (!o.h || Math.hypot(x - o.h.x, y - o.h.y) > 60) o.h = { ...(o.h || {}), x, y, andaT: 0, mortoT: 0 };
    o.tx = x; o.ty = y; o.em = agora;
    Object.assign(o.h, {
      dx, dy, movendo: anda, atk, dur: dur || 18, combo, rol, arma: ARMAS[arma] ? arma : 'espada',
      montado, eq: { armadura: armadura ? 'x' : null }, morrendo: morte, furia, kl,
      inv: 0, vit: 0, pose: 0, dash: 0, flur: 0
    });
  }

  function guardarJogador(p) {
    let o = outros.get(p.id);
    const chave = p.l.join('');
    if (!o) outros.set(p.id, (o = { id: p.id, em: 0, h: null }));
    if (o.chave !== chave) { o.chave = chave; o.arte = arte(p.l); }
    o.nome = p.n;
    aplicar(o, p.s);
  }

  function receber(m) {
    if (m.t === 'p') { ping = Math.round(performance.now() - m.h); online = m.on; }
    else if (m.t === 'l') { outros.clear(); m.p.forEach(guardarJogador); }
    else if (m.t === 'j') guardarJogador(m.p);
    else if (m.t === 'x') outros.delete(m.id);
    else if (m.t === 's') { const o = outros.get(m.id); if (o) aplicar(o, m.s); }
    else if (m.t === 'c') mostrar(m.id, m.n, m.x);
    else if (m.t === 'h') novoPapel(m);
    else if (!jogando || m.a !== h.local) return; // mensagem de uma área que já deixei
    else if (m.t === 'm') copiar(m.l);
    else if (m.t === 'k') { for (const s of slimes) if (m.l.includes(s.i)) s.morto = 1; }
    else if (m.t === 'd') levarGolpes(m.l);
    else if (m.t === 'n') atender(m.l);
  }

  /* ===== monstros compartilhados =====
     Um jogador por área ("dono") roda a IA; os outros copiam e avisam os golpes. */
  const CAMPOS = ['i', 'x', 'y', 'vida', 'mx', 'f', 'hit', 'b', 'est', 'inv', 'gh', 'dg', 'dim', 'manso', 'sit', 'up',
    'st', 'tm', 'aa', 'f2', 'ativo', 'cd', 'fl', 'v', 'r', 'n', 'pz', 'rays', 'onda', 'marcas'];
  const PERTO = 260;
  let fotoEm = 0, fotoAntes = '', serie = 0;
  const prefixo = Math.random().toString(36).slice(2, 6);
  const convidado = () => !!papel && !papel.host && papel.o > 0;
  const dono = () => !!papel && papel.host && papel.o > 0;
  const arred = (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v);
  const foto = m => { const o = {}; for (const k of CAMPOS) if (m[k] !== undefined) o[k] = m[k]; return o; };
  const darId = m => { if (!m.i) m.i = prefixo + (++serie); };
  // chefes de sala fechada (estátua e Devorador na dimensão) recompensam todo mundo na sala
  const perto = m => m.est || m.dim || Math.hypot(m.x - h.x, m.y - h.y) < PERTO;

  function novoPapel(m) {
    if (!jogando || m.a !== h.local) return;
    const virouDono = m.eu && !(papel && papel.host);
    papel = { a: m.a, host: !!m.eu, o: m.o, sincronizado: papel && papel.a === m.a ? papel.sincronizado : false };
    if (virouDono) for (const s of slimes) { darId(s); s.ult = s.vida; }
    fotoAntes = '';
  }

  // convidado: aplica a foto que veio do dono
  function copiar(lista) {
    if (!convidado()) return;
    const antigos = new Map(slimes.filter(s => s.i).map(s => [s.i, s])), agora = performance.now();
    pedir(slimes.filter(s => !s.i && (papel.sincronizado || s.b === 2))); // chefe de missão pede já na chegada
    const nova = lista.map(d => {
      let s = antigos.get(d.i);
      if (!s) return { ...d, kx: 0, ky: 0, tx: d.x, ty: d.y, base: d.vida };
      antigos.delete(d.i);
      const { x, y, vida, hit, ...resto } = d;
      Object.assign(s, resto);
      s.tx = x; s.ty = y; s.hit = Math.max(s.hit, hit);
      if (Math.hypot(x - s.x, y - s.y) > 60) { s.x = x; s.y = y; }
      if (!(vida > s.vida && agora - (s.golpeEm || 0) < 500)) s.vida = s.base = vida;
      return s;
    });
    for (const s of antigos.values()) if (s.morto) nova.push(s);
    slimes = nova;
    papel.sincronizado = true;
    if (h.local === 'kan' && DIM) {
      const chefe = slimes.find(s => s.gh === 3);
      if (!chefe || !chefe.sit) DIM.ini = 1;
      if (chefe && chefe.f2 && !DIM.f2) kanFase2(chefe);
    }
  }

  // convidado: monstro criado por uma missão minha é pedido ao dono
  function pedir(novos) {
    if (novos.length) manda({ t: 'n', l: novos.slice(0, 8).map(foto) });
  }

  function atender(lista) {
    if (!dono()) return;
    for (const d of lista) {
      if (slimes.length >= 40 || (d.b === 2 && slimes.some(s => s.b === 2)) || !Number.isFinite(d.x + d.y + d.vida)) continue;
      const s = { ...foto(d), i: undefined, kx: 0, ky: 0 };
      darId(s); s.ult = s.vida; slimes.push(s);
    }
  }

  function levarGolpes(lista) {
    if (!dono()) return;
    for (const [id, n, kx, ky, pz] of lista) {
      const s = slimes.find(m => m.i === id);
      if (!s || !(n > 0)) continue;
      const dano = Math.min(60, n), lim = v => Math.max(-6, Math.min(6, +v || 0));
      s.vida -= dano;
      if (s.ult !== undefined) s.ult -= dano;
      if (s.vp != null) s.vp -= dano;
      s.hit = Math.max(s.hit, 14); s.kx = lim(kx); s.ky = lim(ky);
      if (pz > 0) s.pz = Math.min(150, pz);
    }
  }

  // convidado: sofre os ataques especiais dos chefes copiados
  function perigos(s, d) {
    const livre = () => h.inv < 0 && h.rol <= 0 && !h.morte;
    if (s.st !== undefined && (s.b === 2 || s.gh === 3)) {
      if (s.st !== 2) s.acertouDash = 0;
      else if (d < 18 && !s.acertouDash && livre()) { s.acertouDash = 1; ferir(s.f2 ? 3 : 2); }
      if (s.st === 4 && d < (s.gh === 3 ? (s.f2 ? 48 : 40) : (s.f2 ? 46 : 36)) && livre()) ferir(1, 22);
    }
    const chao = s.est ? s.rays : s.inv ? s.marcas : null;
    if (chao) {
      const antes = s.feito || new Set(), agora = new Set();
      for (const r of chao) {
        const chave = Math.round(r.x) + ':' + Math.round(r.y);
        r.t--;
        if (r.t <= 0) {
          agora.add(chave);
          if (!antes.has(chave) && Math.hypot(h.x - r.x, h.y - r.y) < (s.inv ? 19 : 18) && livre()) ferir(s.inv && s.f2 ? 2 : 1);
        }
      }
      s.feito = agora;
    }
    if (s.onda) {
      s.onda.r += 2.6;
      if (!s.acertouOnda && Math.abs(Math.hypot(h.x - s.x, h.y - s.y) - s.onda.r) < 6 && livre()) { s.acertouOnda = 1; ferir(1); }
    } else s.acertouOnda = 0;
  }

  // dono: cada monstro persegue o jogador mais próximo, seja quem for
  function ia(s, a, b, d) {
    if (convidado()) {
      s.x += (s.tx - s.x) * .35 || 0; s.y += (s.ty - s.y) * .35 || 0;
      if (s.tm > 0) s.tm--;
      perigos(s, d);
      return;
    }
    let alvo = null, menor = h.morte ? Infinity : d;
    if (dono()) for (const o of outros.values()) {
      if (!o.h || o.h.morrendo || performance.now() - o.em > SUMIR_MS) continue;
      const dist = Math.hypot(o.h.x - s.x, o.h.y - s.y);
      if (dist < menor) { menor = dist; alvo = o.h; }
    }
    if (!alvo) return iaInimigo(s, a, b, d);
    const meu = h;
    h = { x: alvo.x, y: alvo.y, inv: 999, rol: 1, morte: 0, esc: 0 }; // alvo distante: o dano é calculado na tela dele
    try { iaInimigo(s, alvo.x - s.x, alvo.y - s.y, menor || 1); }
    finally { h = meu; }
  }

  function antesDaMorte() {
    if (convidado()) {
      const golpes = [];
      for (const s of slimes) {
        if (!s.i) continue;
        if (s.morto) { s.vida = 0; continue; }
        const dano = (s.base ?? s.vida) - s.vida;
        if (dano > 0) {
          golpes.push([s.i, arred(0, dano), arred(0, s.kx), arred(0, s.ky), s.pz | 0]);
          s.meu = 1; s.golpeEm = performance.now(); s.kx = s.ky = 0;
        }
        if (s.vida <= 0) s.vida = .01; // quem confirma a morte é o dono
        s.base = s.vida;
      }
      if (golpes.length) manda({ t: 'd', l: golpes });
      if (papel.sincronizado) {
        pedir(slimes.filter(s => !s.i));
        slimes = slimes.filter(s => s.i);
      }
    } else if (dono()) {
      const mortos = [];
      for (const s of slimes) {
        darId(s);
        if (s.ult !== undefined && s.vida < s.ult) s.meu = 1;
        s.ult = s.vida;
        if (s.vida <= 0) mortos.push(s.i);
      }
      if (mortos.length) manda({ t: 'k', l: mortos });
    } else return;
    // recompensa só para quem ajudou ou estava por perto
    slimes = slimes.filter(s => s.vida > 0 || s.meu || perto(s));
  }

  function enviarFoto(agora) {
    if (!dono() || agora - fotoEm < 66) return;
    const txt = JSON.stringify({ t: 'm', l: (slimes.forEach(darId), slimes.slice(0, 80).map(foto)) }, arred);
    if (txt === fotoAntes && agora - fotoEm < 900) return;
    fotoAntes = txt; fotoEm = agora;
    if (ws && ws.readyState === 1) ws.send(txt);
  }

  /* ===== chat ===== */
  const estilo = document.createElement('style');
  estilo.textContent = `
  #chatbt{position:fixed;z-index:4;left:10px;bottom:calc(92px + env(safe-area-inset-bottom));width:48px;height:48px;border:3px solid #c99a6b;border-radius:10px;background:#2a1c3d;font-size:22px}
  #chatlog{position:fixed;z-index:4;left:10px;bottom:calc(148px + env(safe-area-inset-bottom));max-width:min(72vw,360px);pointer-events:none;font:13px "Trebuchet MS",sans-serif;color:#fff}
  #chatlog div{background:rgba(27,20,48,.78);border-radius:6px;padding:3px 7px;margin-top:3px;overflow-wrap:anywhere}
  #chatlog b{color:#ffe27a}
  #chatform{display:none;position:fixed;z-index:9;left:8px;right:8px;margin:auto;max-width:480px;top:calc(52px + env(safe-area-inset-top));gap:6px}
  #chatform input{flex:1;min-width:0;padding:10px;font:16px "Trebuchet MS",sans-serif;background:#150f33;color:#f5e6c0;border:2px solid #b9955a;border-radius:8px;user-select:text;-webkit-user-select:text}
  #chatform button{padding:0 14px;font:bold 14px monospace;border:0;border-radius:8px;background:#ffd977;color:#2a1c3d}
  .menu #chatbt,.menu #chatlog,.menu #chatform{display:none!important}`;
  document.head.appendChild(estilo);
  const chatbt = document.createElement('button'), chatlog = document.createElement('div'), chatform = document.createElement('form');
  chatbt.id = 'chatbt'; chatbt.textContent = '💬'; chatbt.setAttribute('aria-label', 'Abrir chat');
  chatlog.id = 'chatlog'; chatform.id = 'chatform';
  chatform.innerHTML = '<input maxlength="120" placeholder="Escreva e toque em Enviar" autocomplete="off" enterkeyhint="send"><button>Enviar</button>';
  document.body.append(chatlog, chatbt, chatform);
  const campo = chatform.querySelector('input'), falas = new Map();
  const abrirChat = () => { chatform.style.display = 'flex'; for (const k in tec) tec[k] = 0; joy = null; campo.focus(); };
  const fecharChat = () => { chatform.style.display = 'none'; campo.value = ''; campo.blur(); };
  function mostrar(id, quem, texto) {
    const linha = document.createElement('div'), b = document.createElement('b');
    b.textContent = quem + ': ';
    linha.append(b, document.createTextNode(texto));
    chatlog.appendChild(linha);
    while (chatlog.children.length > 5) chatlog.firstChild.remove();
    setTimeout(() => linha.remove(), 12000);
    falas.set(id, { texto, ate: performance.now() + 5000 });
  }
  for (const el of [chatbt, chatform]) el.addEventListener('pointerdown', e => e.stopPropagation());
  chatbt.addEventListener('click', () => (chatform.style.display === 'flex' ? fecharChat() : abrirChat()));
  chatform.addEventListener('submit', e => {
    e.preventDefault();
    const texto = campo.value.trim();
    if (texto) {
      if (!ws || ws.readyState !== 1) return mostrar('eu', 'Sistema', 'sem conexão, tente de novo');
      manda({ t: 'c', x: texto });
      mostrar('eu', meuPersonagem().nome, texto);
    }
    fecharChat();
  });
  // enquanto digita, as teclas não movem o personagem
  campo.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') fecharChat(); });
  addEventListener('keydown', e => { if (e.key === 'Enter' && jogando && document.activeElement !== campo) { e.preventDefault(); abrirChat(); } });

  function balao(id, x, y) {
    const f = falas.get(id);
    if (!f || performance.now() > f.ate) return;
    const texto = f.texto.length > 40 ? f.texto.slice(0, 39) + '…' : f.texto;
    const px = x * innerWidth / VW, py = y * innerHeight / VH - 22, w = tg.measureText(texto).width + 14;
    tg.fillStyle = '#fff6dc'; tg.fillRect(px - w / 2, py - 14, w, 19);
    tg.fillStyle = '#2a1c3d'; tg.fillText(texto, px, py);
  }

  // roda a cada quadro lógico do jogo (60 por segundo)
  function passo() {
    const agora = performance.now(), area = jogando ? h.local : null, p = meuPersonagem();
    // "apto": posso calcular os monstros (não estou pausado, morto, no tutorial ou em segundo plano)
    const apto = area && !tut && !aberto && !painel && !h.morte && !h.vit && !document.hidden ? 1 : 0;
    if (papel && papel.a !== area) papel = null;
    const nova = JSON.stringify([area, p.nome, meuVisual(p), apto]);
    if (ws && ws.readyState === 1 && nova !== assinatura) {
      assinatura = nova; if (!area) outros.clear();
      const s = area ? meuEstado() : null;
      manda({ t: 'oi', n: p.nome, l: meuVisual(p), a: area, s, q: apto });
      ultimo = JSON.stringify(s); enviadoEm = agora;
    } else if (area && agora - enviadoEm >= ENVIO_MS) {
      const s = meuEstado(), txt = JSON.stringify(s);
      if (txt !== ultimo || agora - enviadoEm >= VIVO_MS) { manda({ t: 's', s }); ultimo = txt; enviadoEm = agora; }
    }
    if (!jogando) tg.clearRect(0, 0, innerWidth, innerHeight);
    if (area) enviarFoto(agora);

    for (const o of outros.values()) {
      const r = o.h; if (!r) continue;
      // previsão curta (máx. 100 ms) + suavização, sem segurar os pacotes em fila
      const idade = Math.min(100, agora - o.em), prever = r.movendo || r.rol ? idade : 0;
      r.x += (o.tx + o.vx * prever - r.x) * .35;
      r.y += (o.ty + o.vy * prever - r.y) * .35;
      r.andaT = r.movendo ? r.andaT + .16 : 0; r.anda = r.andaT;
      if (r.atk > 0) r.atk--;
      if (r.rol > 0) r.rol--;
      r.mortoT = r.morrendo ? Math.min(90, r.mortoT + 1) : 0; r.morte = r.mortoT;
    }
  }

  function desenharOutro(o, x, y) {
    const meu = h, s = sprites, p = poses, paleta = { ...PAL };
    h = o.h; sprites = o.arte.sprites; poses = o.arte.poses; Object.assign(PAL, o.arte.pal);
    try { heroi(x, y); }
    finally { h = meu; sprites = s; poses = p; Object.assign(PAL, paleta); }
  }

  function nome(texto, x, y, cor) {
    const px = x * innerWidth / VW, py = y * innerHeight / VH;
    tg.strokeText(texto, px, py); tg.fillStyle = cor; tg.fillText(texto, px, py);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && jogando) { const p = meuPersonagem(); manda({ t: 'oi', n: p.nome, l: meuVisual(p), a: h.local, q: 0 }); assinatura = ''; }
  });

  window.MP = {
    ia, antesDaMorte,
    // chamado pelo jogo antes de ordenar a lista de desenho
    desenhar(lista, ox, oy) {
      tg.clearRect(0, 0, innerWidth, innerHeight);
      if (!jogando) return;
      const agora = performance.now();
      tg.font = 'bold 13px "Trebuchet MS",sans-serif';
      tg.textAlign = 'center'; tg.lineWidth = 3; tg.lineJoin = 'round'; tg.strokeStyle = '#1b1430';
      for (const o of outros.values()) {
        if (!o.h || agora - o.em > SUMIR_MS) continue;
        const x = Math.round(o.h.x - ox), y = Math.round(o.h.y - oy);
        lista.push({ y: o.h.y, d: () => desenharOutro(o, x, y) });
        nome(o.nome, x, y - (o.h.montado ? 40 : 24), '#ffffff');
        balao(o.id, x, y - (o.h.montado ? 40 : 24));
      }
      nome(meuPersonagem().nome, h.x - ox, h.y - oy - (h.montado ? 40 : 24), '#ffe27a');
      balao('eu', h.x - ox, h.y - oy - (h.montado ? 40 : 24));
      tg.font = '11px monospace';
      const info = ping === null ? 'conectando...' : `${online} online · ${ping} ms`;
      tg.strokeText(info, innerWidth / 2, 12); tg.fillStyle = '#cfe6ff'; tg.fillText(info, innerWidth / 2, 12);
    }
  };

  const atualizarOriginal = atualizar;
  atualizar = function () { atualizarOriginal(); passo(); };
  setInterval(() => manda({ t: 'p', h: performance.now() }), 3000);
  conectar();
})();
