// Servidor multiplayer do Cristalia (Cloudflare Worker + Durable Object).
// Cada mensagem é repassada na hora, sem "tick" no servidor, para não somar atraso.
import jogo from './index.html'; // o Wrangler embute o jogo no Worker

const AREAS = ['ilha', 'vila', 'norte', 'cidade', 'solo', 'ghoul', 'dg', 'boss', 'kan'];
const MAX_JOGADORES = 60;
const MAX_POR_SEGUNDO = 100;
const HOST_PARADO_MS = 2500;
const TAM_ESTADO = 15;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(jogo, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    if (url.pathname !== '/ws') return new Response('Não encontrado', { status: 404 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Use WebSocket', { status: 426 });
    const origem = req.headers.get('Origin');
    let okOrigem = !origem;
    try { okOrigem = okOrigem || new URL(origem).host === url.host; } catch {}
    if (!okOrigem) return new Response('Origem não permitida', { status: 403 });
    // "sam" pede o datacenter mais próximo da América do Sul que aceite Durable Objects.
    const id = env.SALA.idFromName('mundo-1');
    return env.SALA.get(id, { locationHint: 'sam' }).fetch(req);
  }
};

export function limparNome(n) {
  return String(n ?? '').replace(/[<>&"\p{C}]/gu, '').trim().slice(0, 14) || 'Herói';
}
export const limparTexto = x => String(x ?? '').replace(/\p{C}/gu, '').trim().slice(0, 120);
export function limparOferta(o) {
  const r = { m: 0, f: 0, i: [], q: {} };
  if (!o || typeof o !== 'object') return r;
  r.m = Math.min(1e7, Math.max(0, num(o.m) | 0)); r.f = Math.min(1e6, Math.max(0, num(o.f) | 0));
  for (const e of Array.isArray(o.i) ? o.i.slice(0, 12) : []) if (Array.isArray(e)) r.i.push([String(e[0]).slice(0, 12), Math.min(10, Math.max(0, num(e[1]) | 0))]);
  const q = o.q && typeof o.q === 'object' ? o.q : {};
  for (const id of Object.keys(q).slice(0, 6)) r.q[id.slice(0, 12)] = Math.min(99, Math.max(0, num(q[id]) | 0));
  return r;
}
const publico = d => ({ id: d.id, n: d.n, l: d.l, s: d.s });
const num = v => (Number.isFinite(v) ? v : 0);
const visual = l => Array.from({ length: 5 }, (_, i) => Math.min(5, Math.max(0, num(l?.[i]) | 0)));
const estado = s => (Array.isArray(s) && s.length === TAM_ESTADO
  ? s.map(v => (typeof v === 'string' ? v.slice(0, 12) : num(v))) : null);

export class Sala {
  constructor(ctx) {
    this.ctx = ctx;
    this.ritmo = new WeakMap();
    this.falou = new WeakMap();
    this.visto = new Map();
    this.trocas = new Map(); // id do jogador -> troca em andamento (par compartilhado)
    this.pedTr = new Map();  // "de>para" -> hora do pedido de troca
  }

  async fetch() {
    if (this.ctx.getWebSockets().length >= MAX_JOGADORES) return new Response('Servidor cheio', { status: 503 });
    const [cliente, servidor] = Object.values(new WebSocketPair());
    this.entrar(servidor);
    return new Response(null, { status: 101, webSocket: cliente });
  }

  entrar(ws) {
    this.ctx.acceptWebSocket(ws);
    ws.serializeAttachment({ id: crypto.randomUUID().slice(0, 8), n: 'Herói', l: visual(), a: null, s: null, q: 0, host: 0, al: [], pd: [] });
  }

  webSocketMessage(ws, texto) {
    // "m" é a foto dos monstros, enviada só pelo dono da área; o resto é pequeno
    if (typeof texto !== 'string' || texto.length > 24000 || this.excedeu(ws)) return;
    let m;
    try { m = JSON.parse(texto); } catch { return; }
    if (!m || (m.t !== 'm' && m.t !== 'n' && texto.length > 2000)) return;
    const eu = ws.deserializeAttachment();
    if (m.t === 'p') return this.enviar(ws, { t: 'p', h: num(m.h), on: this.ctx.getWebSockets().length });

    if (m.t === 'oi') {
      const area = AREAS.includes(m.a) ? m.a : null;
      const antes = eu.a;
      if (antes && antes !== area) this.espalhar(ws, antes, { t: 'x', id: eu.id });
      Object.assign(eu, { n: limparNome(m.n), l: visual(m.l), a: area, q: area && m.q ? 1 : 0 });
      if (antes !== area) { eu.s = null; eu.host = 0; }
      eu.s = estado(m.s) ?? eu.s;
      ws.serializeAttachment(eu);
      if (area) {
        this.espalhar(ws, area, { t: 'j', p: publico(eu) });
        if (antes !== area) this.enviar(ws, { t: 'l', p: this.naArea(ws, area).map(o => publico(o.deserializeAttachment())) });
      }
      if (antes && antes !== area) this.escolherDono(antes);
      if (area) this.escolherDono(area);
      return;
    }

    if (m.t === 'al') return this.alianca(ws, eu, m);
    if (m.t === 'tr') return this.troca(ws, eu, m);

    if (m.t === 'r') {
      // recompensa repassada: só chega em quem é meu aliado
      const to = String(m.to ?? '').slice(0, 8);
      if (!(eu.al || []).includes(to)) return;
      const alvo = this.porId(to);
      const moedas = Math.min(20000, Math.max(0, num(m.m) | 0)), frag = Math.min(1000, Math.max(0, num(m.f) | 0));
      if (alvo && (moedas || frag)) this.enviar(alvo, { t: 'r', de: eu.id, n: eu.n, m: moedas, f: frag });
      return;
    }

    if (m.t === 'c') {
      const x = limparTexto(m.x), agora = Date.now();
      if (!x || agora - (this.falou.get(ws) || 0) < 700) return;
      this.falou.set(ws, agora);
      const msg = JSON.stringify({ t: 'c', id: eu.id, n: eu.n, x });
      for (const o of this.ctx.getWebSockets()) if (o !== ws) { try { o.send(msg); } catch {} }
      return;
    }

    if (!eu.a) return;

    if (m.t === 's') {
      const s = estado(m.s);
      if (!s) return;
      eu.s = s;
      ws.serializeAttachment(eu);
      this.espalhar(ws, eu.a, { t: 's', id: eu.id, s });
      if (eu.host) this.visto.set(eu.a, Date.now()); else this.vigiar(eu.a);
      return;
    }

    if ((m.t === 'm' || m.t === 'k') && eu.host && Array.isArray(m.l)) {
      this.visto.set(eu.a, Date.now());
      return this.espalhar(ws, eu.a, { t: m.t, a: eu.a, l: m.l.slice(0, 80) });
    }

    if ((m.t === 'd' || m.t === 'n') && !eu.host && Array.isArray(m.l)) {
      const dono = this.naArea(ws, eu.a).find(o => o.deserializeAttachment().host);
      if (dono) this.enviar(dono, { t: m.t, a: eu.a, l: m.l.slice(0, 40) });
    }
  }

  porId(id) { return this.ctx.getWebSockets().find(o => o.deserializeAttachment()?.id === id); }

  // Troca entre dois jogadores. O servidor só repassa e sincroniza as confirmações;
  // quem confirma precisa ter visto a versão mais recente das duas ofertas (campo v).
  troca(ws, eu, m) {
    const k = m.k, to = String(m.to ?? '').slice(0, 8), par = this.trocas.get(eu.id);
    const outro = par ? this.porId(par.a === eu.id ? par.b : par.a) : null;
    const dele = par ? (par.a === eu.id ? par.b : par.a) : null;
    if (k === 'pedir') {
      if (!to || to === eu.id || par || !this.porId(to)) return;
      if (this.pedTr.size > 200) for (const [c, t] of this.pedTr) if (Date.now() - t > 120000) this.pedTr.delete(c);
      this.pedTr.set(eu.id + '>' + to, Date.now());
      return this.enviar(this.porId(to), { t: 'tr', k: 'pedir', de: eu.id, n: eu.n });
    }
    if (k === 'aceitar' || k === 'recusar') {
      const chave = to + '>' + eu.id, t0 = this.pedTr.get(chave), alvo = this.porId(to);
      if (!t0 || Date.now() - t0 > 120000 || !alvo) return;
      this.pedTr.delete(chave);
      if (k === 'recusar') return this.enviar(alvo, { t: 'tr', k: 'recusou', de: eu.id, n: eu.n });
      if (par || this.trocas.has(to)) return;
      const novo = { a: eu.id, b: to, ver: 0, ok: {} };
      this.trocas.set(eu.id, novo); this.trocas.set(to, novo);
      return this.enviar(alvo, { t: 'tr', k: 'aceitou', de: eu.id, n: eu.n });
    }
    if (!par || !outro) { if (par) this.fimTroca(par); return this.enviar(ws, { t: 'tr', k: 'cancelou' }); }
    if (k === 'cancelar') { this.fimTroca(par); return this.enviar(outro, { t: 'tr', k: 'cancelou', de: eu.id }); }
    if (k === 'oferta') {
      par.ver++; par.ok = {};
      this.enviar(ws, { t: 'tr', k: 'v', v: par.ver });
      return this.enviar(outro, { t: 'tr', k: 'oferta', de: eu.id, o: limparOferta(m.o), v: par.ver });
    }
    if (k === 'dup') {
      const d = (Array.isArray(m.d) ? m.d : []).slice(0, 12).map(x => String(x).slice(0, 12));
      return this.enviar(outro, { t: 'tr', k: 'dup', de: eu.id, d });
    }
    if (k === 'ok') {
      if (num(m.v) !== par.ver) return this.enviar(ws, { t: 'tr', k: 'reset' });
      par.ok[eu.id] = true;
      this.enviar(outro, { t: 'tr', k: 'ok', de: eu.id });
      if (par.ok[par.a] && par.ok[par.b]) {
        this.fimTroca(par);
        this.enviar(ws, { t: 'tr', k: 'fim', de: dele }); this.enviar(outro, { t: 'tr', k: 'fim', de: eu.id });
      }
      return;
    }
    if (k === 'desok') { par.ok[eu.id] = false; this.enviar(outro, { t: 'tr', k: 'desok', de: eu.id }); }
  }

  fimTroca(par) { this.trocas.delete(par.a); this.trocas.delete(par.b); }

  // Aliança: pedir -> aceitar/recusar; "sair" desfaz. Funciona entre áreas diferentes.
  alianca(ws, eu, m) {
    const to = String(m.to ?? '').slice(0, 8), k = m.k;
    if (!to || to === eu.id) return;
    const alvo = this.porId(to);
    if (!alvo) return;
    const d = alvo.deserializeAttachment();
    eu.al ||= []; eu.pd ||= []; d.al ||= []; d.pd ||= [];
    if (k === 'pedir') {
      if (d.al.includes(eu.id)) return;
      if (!d.pd.includes(eu.id)) { d.pd = [...d.pd, eu.id].slice(-5); alvo.serializeAttachment(d); }
      this.enviar(alvo, { t: 'al', k: 'pedir', de: eu.id, n: eu.n });
    } else if (k === 'aceitar') {
      if (!eu.pd.includes(to) || eu.al.length >= 8 || d.al.length >= 8) return;
      eu.pd = eu.pd.filter(x => x !== to);
      if (!eu.al.includes(to)) eu.al.push(to);
      if (!d.al.includes(eu.id)) d.al.push(eu.id);
      ws.serializeAttachment(eu); alvo.serializeAttachment(d);
      this.enviar(alvo, { t: 'al', k: 'aceitou', de: eu.id, n: eu.n });
    } else if (k === 'recusar') {
      if (!eu.pd.includes(to)) return;
      eu.pd = eu.pd.filter(x => x !== to);
      ws.serializeAttachment(eu);
      this.enviar(alvo, { t: 'al', k: 'recusou', de: eu.id, n: eu.n });
    } else if (k === 'sair') {
      eu.al = eu.al.filter(x => x !== to); d.al = d.al.filter(x => x !== eu.id);
      ws.serializeAttachment(eu); alvo.serializeAttachment(d);
      this.enviar(alvo, { t: 'al', k: 'saiu', de: eu.id, n: eu.n });
    }
  }

  // Um jogador por área calcula os monstros; os outros recebem a cópia dele.
  escolherDono(area, evitar) {
    const todos = this.ctx.getWebSockets().filter(o => o.deserializeAttachment()?.a === area);
    const aptos = todos.filter(o => o !== evitar && o.deserializeAttachment().q);
    const dono = aptos.find(o => o.deserializeAttachment().host) || aptos[0] || null;
    for (const o of todos) {
      const d = o.deserializeAttachment();
      d.host = o === dono ? 1 : 0;
      o.serializeAttachment(d);
      this.enviar(o, { t: 'h', a: area, eu: d.host, o: todos.length - 1 });
    }
    this.visto.set(area, Date.now());
  }

  // Se o dono travou (aba em segundo plano, internet caiu), passa a vez.
  vigiar(area) {
    if (Date.now() - (this.visto.get(area) || 0) < HOST_PARADO_MS) return;
    const dono = this.ctx.getWebSockets().find(o => {
      const d = o.deserializeAttachment();
      return d?.a === area && d.host;
    });
    this.escolherDono(area, dono);
  }

  webSocketClose(ws) { this.sair(ws); }
  webSocketError(ws) { this.sair(ws); }

  sair(ws) {
    const eu = ws.deserializeAttachment();
    const area = eu?.a;
    const par = eu && this.trocas.get(eu.id);
    if (par) {
      this.fimTroca(par);
      const o = this.porId(par.a === eu.id ? par.b : par.a);
      if (o) this.enviar(o, { t: 'tr', k: 'cancelou', de: eu.id });
    }
    for (const id of eu?.al || []) {
      const o = this.porId(id);
      if (!o) continue;
      const d = o.deserializeAttachment();
      d.al = (d.al || []).filter(x => x !== eu.id);
      o.serializeAttachment(d);
      this.enviar(o, { t: 'al', k: 'saiu', de: eu.id, n: eu.n });
    }
    if (eu) { eu.al = []; eu.pd = []; try { ws.serializeAttachment(eu); } catch {} }
    if (area) {
      this.espalhar(ws, area, { t: 'x', id: eu.id });
      eu.a = null; eu.q = 0; eu.host = 0;
      ws.serializeAttachment(eu);
      this.escolherDono(area);
    }
    try { ws.close(1000); } catch {}
  }

  excedeu(ws) {
    const agora = Date.now();
    let r = this.ritmo.get(ws);
    if (!r || agora - r.desde >= 1000) this.ritmo.set(ws, (r = { desde: agora, n: 0 }));
    return ++r.n > MAX_POR_SEGUNDO;
  }

  naArea(eu, area) {
    return this.ctx.getWebSockets().filter(o => o !== eu && o.deserializeAttachment()?.a === area);
  }

  espalhar(eu, area, msg) {
    const texto = JSON.stringify(msg);
    for (const o of this.naArea(eu, area)) { try { o.send(texto); } catch {} }
  }

  enviar(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch {} }
}
