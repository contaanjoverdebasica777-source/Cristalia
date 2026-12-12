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
    if (origem && new URL(origem).host !== url.host) return new Response('Origem não permitida', { status: 403 });
    // "sam" pede o datacenter mais próximo da América do Sul que aceite Durable Objects.
    const id = env.SALA.idFromName('mundo-1');
    return env.SALA.get(id, { locationHint: 'sam' }).fetch(req);
  }
};

export function limparNome(n) {
  return String(n ?? '').replace(/[<>&"\p{C}]/gu, '').trim().slice(0, 14) || 'Herói';
}
export const limparTexto = x => String(x ?? '').replace(/\p{C}/gu, '').trim().slice(0, 120);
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
  }

  async fetch() {
    if (this.ctx.getWebSockets().length >= MAX_JOGADORES) return new Response('Servidor cheio', { status: 503 });
    const [cliente, servidor] = Object.values(new WebSocketPair());
    this.entrar(servidor);
    return new Response(null, { status: 101, webSocket: cliente });
  }

  entrar(ws) {
    this.ctx.acceptWebSocket(ws);
    ws.serializeAttachment({ id: crypto.randomUUID().slice(0, 8), n: 'Herói', l: visual(), a: null, s: null, q: 0, host: 0 });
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
