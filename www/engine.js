// AI Paper Trader, standalone engine for the phone app.
// Same logic as the Node version (feed, demo broker, AI controller with the limit setting),
// but it runs inside the app. Settings and the demo account are saved on the phone.
(function () {
  'use strict';
  const KEY = 'aipt.settings', SAVE = 'aipt.account';
  const DEFAULTS = {
    symbol: 'BTCUSDT', interval: '1m', feed: 'binance', mockCandleSec: 10,
    provider: 'nvidia', limitMode: 'limited', maxCallsPerDay: 250, unlimitedIntervalSec: 5, fallbackToRules: true,
    nvidiaKey: '', nvidiaModel: 'meta/llama-3.3-70b-instruct',
    geminiKey: '', geminiModel: 'gemini-2.5-flash',
    groqKey: '', groqModel: 'llama-3.3-70b-versatile',
    startBalance: 10000, feePct: 0.1, slippagePct: 0.02, maxPositionPct: 50, maxDailyLossPct: 5, tradeCooldownSec: 30,
    aiTimeoutSec: 60,
  };
  const PROVIDERS = ['nvidia', 'gemini', 'groq', 'rules'];
  const NAMES = { nvidia: 'NVIDIA', gemini: 'Gemini', groq: 'Groq' };

  const load = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
  const store = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } };
  const today = () => new Date().toISOString().slice(0, 10);
  const intervalSeconds = (s) => (parseInt(s, 10) || 1) * ({ m: 60, h: 3600, d: 86400 }[String(s).slice(-1)] || 60);
  const fetchT = (url, opts, ms) => Promise.race([
    fetch(url, opts),
    new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out after ' + ms / 1000 + 's')), ms)),
  ]);

  // ---- indicators + rule bot ---------------------------------------------------
  const sma = (v, n) => (v.length < n ? null : v.slice(-n).reduce((a, b) => a + b, 0) / n);
  function ema(v, n) {
    if (v.length < n) return null;
    const k = 2 / (n + 1); let e = v.slice(0, n).reduce((a, b) => a + b, 0) / n;
    for (let i = n; i < v.length; i++) e = v[i] * k + e * (1 - k);
    return e;
  }
  function rsi(v, n = 14) {
    if (v.length < n + 1) return null;
    let g = 0, l = 0;
    for (let i = v.length - n; i < v.length; i++) { const d = v[i] - v[i - 1]; if (d >= 0) g += d; else l -= d; }
    return l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  function snapshot(closes) {
    const last = closes[closes.length - 1];
    const chg = (n) => (closes.length > n ? (last / closes[closes.length - 1 - n] - 1) * 100 : null);
    return { sma20: sma(closes, 20), sma50: sma(closes, 50), ema12: ema(closes, 12), ema26: ema(closes, 26), rsi14: rsi(closes, 14), chg5: chg(5), chg20: chg(20) };
  }
  const hold = (reason) => ({ action: 'hold', size: 0, sl: 0, tp: 0, reason });
  function ruleBot({ price, ind, pos }) {
    const { ema12, ema26, rsi14, sma50 } = ind;
    if (ema12 == null || ema26 == null || rsi14 == null) return hold('Not enough candles yet');
    if (!pos) {
      if (ema12 > ema26 && rsi14 < 65 && (sma50 == null || price > sma50))
        return { action: 'buy', size: 0.3, sl: price * 0.985, tp: price * 1.03, reason: `Uptrend (EMA12 above EMA26), RSI ${rsi14.toFixed(0)} is not overbought` };
      return hold('No entry signal');
    }
    if (ema12 < ema26) return { action: 'sell', size: 0, sl: 0, tp: 0, reason: 'Trend turned down (EMA12 below EMA26)' };
    if (rsi14 > 75) return { action: 'sell', size: 0, sl: 0, tp: 0, reason: `RSI ${rsi14.toFixed(0)} is overbought, taking profit` };
    return hold('Holding the position');
  }

  // ---- market data ---------------------------------------------------------------------
  function binanceFeed(cfg, on) {
    const WS = ['wss://stream.binance.com:9443', 'wss://data-stream.binance.vision'];
    let idx = 0;
    async function history() {
      let last = '';
      for (const h of ['https://api.binance.com', 'https://data-api.binance.vision']) {
        try {
          const r = await fetchT(`${h}/api/v3/klines?symbol=${cfg.symbol}&interval=${cfg.interval}&limit=200`, {}, 10000);
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const rows = await r.json(); rows.pop(); // last one is still forming
          on.history(rows.map((k) => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })));
          return;
        } catch (e) { last = e.message; }
      }
      throw new Error(`Could not load prices from Binance (${last}). Check your internet, or set Prices to "mock" in Settings.`);
    }
    function connect() {
      let ws;
      try { ws = new WebSocket(`${WS[idx % WS.length]}/ws/${cfg.symbol.toLowerCase()}@kline_${cfg.interval}`); }
      catch { setTimeout(connect, 3000); return; }
      ws.onopen = () => on.status(true);
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (!m.k) return;
        on.kline({ t: m.k.t, o: +m.k.o, h: +m.k.h, l: +m.k.l, c: +m.k.c, v: +m.k.v }, !!m.k.x);
      };
      ws.onclose = () => { on.status(false); idx++; setTimeout(connect, 3000); };
      ws.onerror = () => {};
    }
    return { async start() { await history(); connect(); } };
  }

  function mockFeed(cfg, on) {
    return {
      async start() {
        const ms = cfg.mockCandleSec * 1000; let price = 60000; const hist = [];
        let t = Math.floor(Date.now() / ms) * ms - 200 * ms;
        for (let i = 0; i < 200; i++) {
          const o = price; let h = o, l = o;
          for (let j = 0; j < 10; j++) { price *= 1 + (Math.random() - 0.5) * 0.003; h = Math.max(h, price); l = Math.min(l, price); }
          hist.push({ t, o, h, l, c: price, v: 1 }); t += ms;
        }
        on.history(hist); on.status(true);
        let cur = { t: Math.floor(Date.now() / ms) * ms, o: price, h: price, l: price, c: price, v: 0 };
        setInterval(() => {
          price *= 1 + (Math.random() - 0.5) * 0.0012 + 0.00004 * Math.sin(Date.now() / 90000);
          const slot = Math.floor(Date.now() / ms) * ms;
          if (slot !== cur.t) { on.kline({ ...cur }, true); cur = { t: slot, o: price, h: price, l: price, c: price, v: 0 }; }
          cur.h = Math.max(cur.h, price); cur.l = Math.min(cur.l, price); cur.c = price; cur.v += 1;
          on.kline({ ...cur }, false);
        }, 500);
      },
    };
  }

  // ---- demo broker -------------------------------------------------------------------------
  class Broker {
    constructor(cfg, onTrade) {
      this.cfg = cfg; this.onTrade = onTrade; this.price = null; this.fresh();
      const s = load(SAVE, null);
      if (s && s.startBalance === cfg.startBalance) Object.assign(this, { cash: s.cash, pos: s.pos, trades: s.trades || [], seq: s.seq || 0, dayKey: s.dayKey, dayStart: s.dayStart, halted: !!s.halted });
      setInterval(() => this.persist(), 10000);
    }
    fresh() {
      this.cash = this.cfg.startBalance; this.pos = null; this.trades = []; this.halted = false;
      this.dayKey = today(); this.dayStart = this.cfg.startBalance; this.curve = []; this.lastRec = 0; this.seq = 0;
    }
    reset() { this.fresh(); this.persist(); }
    persist() { store(SAVE, { startBalance: this.cfg.startBalance, cash: this.cash, pos: this.pos, trades: this.trades.slice(-100), seq: this.seq, dayKey: this.dayKey, dayStart: this.dayStart, halted: this.halted }); }
    equity() { return this.cash + (this.pos && this.price != null ? this.pos.qty * this.price : 0); }
    mark(price) {
      const c = this.cfg; this.price = price;
      if (today() !== this.dayKey) { this.dayKey = today(); this.dayStart = this.equity(); this.halted = false; }
      if (this.pos) {
        if (price <= this.pos.sl) this.close('Stop loss hit');
        else if (price >= this.pos.tp) this.close('Take profit hit');
      }
      if (!this.halted && this.equity() <= this.dayStart * (1 - c.maxDailyLossPct / 100)) {
        this.halted = true; if (this.pos) this.close('Daily loss limit reached');
      }
      const now = Date.now();
      if (now - this.lastRec >= 1000) {
        this.lastRec = now; this.curve.push([Math.floor(now / 1000), +this.equity().toFixed(2)]);
        if (this.curve.length > 3000) this.curve.shift();
      }
    }
    no(error) { return { ok: false, error }; }
    buy({ size, sl, tp, reason }) {
      const c = this.cfg;
      if (this.price == null) return this.no('No price yet');
      if (this.halted) return this.no('Daily loss limit reached, paused until tomorrow (UTC)');
      if (this.pos) return this.no('Already holding a position');
      const frac = Math.min(Math.max(+size || 0, 0), c.maxPositionPct / 100);
      if (frac <= 0) return this.no('Size is zero');
      const spend = Math.min(this.equity() * frac, this.cash);
      const fill = this.price * (1 + c.slippagePct / 100);
      const fee = spend * c.feePct / 100, qty = (spend - fee) / fill;
      sl = +sl; tp = +tp;
      if (!(sl > 0 && sl < fill)) sl = fill * 0.98;
      if (!(tp > fill)) tp = fill * 1.04;
      this.cash -= spend; this.pos = { qty, entry: fill, cost: spend, sl, tp, t: Date.now() };
      this.push({ side: 'BUY', price: fill, qty, fee, reason });
      return { ok: true };
    }
    close(reason) {
      const c = this.cfg;
      if (!this.pos) return this.no('No open position to sell');
      const fill = this.price * (1 - c.slippagePct / 100);
      const gross = this.pos.qty * fill, fee = gross * c.feePct / 100, net = gross - fee, pnl = net - this.pos.cost;
      this.cash += net;
      this.push({ side: 'SELL', price: fill, qty: this.pos.qty, fee, pnl, pnlPct: (pnl / this.pos.cost) * 100, reason });
      this.pos = null; return { ok: true };
    }
    push(t) {
      const trade = { id: ++this.seq, t: Date.now(), ...t };
      this.trades.push(trade); if (this.trades.length > 300) this.trades.shift();
      this.persist(); this.onTrade(trade);
    }
    state() {
      const eq = this.equity();
      return {
        price: this.price, cash: this.cash, equity: eq, pnl: eq - this.cfg.startBalance, pnlPct: (eq / this.cfg.startBalance - 1) * 100,
        pos: this.pos ? { ...this.pos, upnl: this.pos.qty * this.price - this.pos.cost } : null,
        halted: this.halted, startBalance: this.cfg.startBalance, trades: this.trades.slice(-100),
      };
    }
  }

  // ---- AI providers ----------------------------------------------------------------------------
  const f = (n) => (n == null ? 'n/a' : Math.abs(n) >= 100 ? n.toFixed(2) : n.toPrecision(6));
  const systemPrompt = (c) => `You are a cautious trading assistant inside a PAPER-TRADING demo (fake money, real market data).
Account rules: spot market, long-only. "buy" opens a long position (only when flat). "sell" closes the whole position (only when holding). "hold" does nothing.
A round trip costs about ${(c.feePct * 2 + c.slippagePct * 2).toFixed(2)}% in fees and slippage, so ignore tiny moves and do not overtrade.
Reply with ONE JSON object and nothing else:
{"action":"buy|sell|hold","size":0.0-1.0,"stop_loss":price,"take_profit":price,"reason":"one short sentence"}
"size" is the fraction of equity to use (max ${c.maxPositionPct / 100}). stop_loss must be below and take_profit above the current price.`;

  function userPrompt(ctx) {
    const rows = ctx.candles.map((c) => `${new Date(c.t).toISOString().slice(11, 19)} O${f(c.o)} H${f(c.h)} L${f(c.l)} C${f(c.c)} V${c.v.toFixed(2)}`).join('\n');
    const i = ctx.ind;
    const pos = ctx.pos ? `HOLDING qty ${ctx.pos.qty.toFixed(6)}, entry ${f(ctx.pos.entry)}, unrealized P&L ${ctx.pos.upnl.toFixed(2)} USD, stop ${f(ctx.pos.sl)}, target ${f(ctx.pos.tp)}` : 'FLAT (no position)';
    return `Market: ${ctx.symbol}, ${ctx.interval} candles. Current price: ${f(ctx.price)}.
Last candles (oldest to newest${ctx.forming ? '; the last one is still forming' : ''}):
${rows}

Indicators: SMA20 ${f(i.sma20)}, SMA50 ${f(i.sma50)}, EMA12 ${f(i.ema12)}, EMA26 ${f(i.ema26)}, RSI14 ${f(i.rsi14)}, change over 5 candles ${f(i.chg5)}%, over 20 candles ${f(i.chg20)}%.

Portfolio: equity ${ctx.equity.toFixed(2)} USD, cash ${ctx.cash.toFixed(2)} USD. Status: ${pos}.
What do you do now?`;
  }

  function parse(text) {
    const s = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    if (!s) throw new Error('The AI sent an empty answer (try a model that is not a "reasoning" model)');
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a < 0 || b < a) throw new Error('The AI did not return JSON');
    const j = JSON.parse(s.slice(a, b + 1));
    const action = String(j.action || 'hold').toLowerCase();
    if (!['buy', 'sell', 'hold'].includes(action)) throw new Error('Unknown action: ' + action);
    return { action, size: +j.size || 0, sl: +j.stop_loss || 0, tp: +j.take_profit || 0, reason: String(j.reason || '').slice(0, 300) };
  }

  async function post(cfg, url, headers, body) {
    const r = await fetchT(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }, cfg.aiTimeoutSec * 1000);
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      const e = new Error(`${r.status} ${txt.replace(/\s+/g, ' ').slice(0, 160)}`);
      if (r.status === 429) { e.rateLimited = true; e.retryAfter = +(r.headers && r.headers.get && r.headers.get('retry-after')) || 60; }
      throw e;
    }
    return r.json();
  }

  async function askModel(cfg, ctx) {
    const p = cfg.provider, user = userPrompt(ctx), system = systemPrompt(cfg);
    if (!cfg[p + 'Key']) throw new Error(`Add your ${NAMES[p] || p} API key in Settings`);
    let text = '';
    if (p === 'gemini') {
      const j = await post(cfg, `https://generativelanguage.googleapis.com/v1beta/models/${cfg.geminiModel}:generateContent`, { 'x-goog-api-key': cfg.geminiKey }, {
        systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0.3, responseMimeType: 'application/json' },
      });
      text = ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).map((x) => x.text || '').join('');
    } else {
      const url = p === 'nvidia' ? 'https://integrate.api.nvidia.com/v1/chat/completions' : 'https://api.groq.com/openai/v1/chat/completions';
      const body = { model: cfg[p + 'Model'], temperature: 0.3, max_tokens: 800, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
      if (p === 'groq') body.response_format = { type: 'json_object' };
      const j = await post(cfg, url, { Authorization: `Bearer ${cfg[p + 'Key']}`, Accept: 'application/json' }, body);
      text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    }
    return parse(text);
  }

  // ---- AI controller: WHEN the AI is asked, and the limit setting ---------------------------------------
  class Controller {
    constructor(cfg, broker, getCtx, onDecision) {
      Object.assign(this, { cfg, broker, getCtx, onDecision, running: true, busy: false, seq: 0 });
      this.reset(); setInterval(() => this.tick(), 1000);
    }
    reset() { this.callsToday = 0; this.day = today(); this.lastCallAt = 0; this.backoffUntil = 0; this.lastTradeAt = 0; this.decisions = []; }
    status() {
      const c = this.cfg;
      return {
        running: this.running, busy: this.busy, limitMode: c.limitMode, provider: c.provider,
        callsToday: this.callsToday, maxCallsPerDay: c.maxCallsPerDay, unlimitedIntervalSec: c.unlimitedIntervalSec, fallback: c.fallbackToRules,
        backoffSec: Math.max(0, Math.ceil((this.backoffUntil - Date.now()) / 1000)),
        missingKey: c.provider !== 'rules' && !c[c.provider + 'Key'], providerName: NAMES[c.provider] || c.provider,
      };
    }
    tick() {
      if (today() !== this.day) { this.day = today(); this.callsToday = 0; }
      if (this.cfg.limitMode === 'unlimited' && this.running && !this.busy && Date.now() - this.lastCallAt >= this.cfg.unlimitedIntervalSec * 1000) this.run('timer');
    }
    onCandleClose() { if (this.cfg.limitMode === 'limited' && this.running) this.run('candle'); }
    blockedReason() {
      const c = this.cfg;
      if (c.provider === 'rules') return null;
      if (Date.now() < this.backoffUntil) return `provider asked us to slow down (${Math.ceil((this.backoffUntil - Date.now()) / 1000)}s left)`;
      if (c.limitMode === 'limited' && this.callsToday >= c.maxCallsPerDay) return `daily cap of ${c.maxCallsPerDay} calls reached`;
      return null;
    }
    async run(trigger) {
      if (this.busy) return;
      const ctx = this.getCtx(); if (!ctx) return;
      const c = this.cfg; this.busy = true;
      const t0 = Date.now(); this.lastCallAt = t0;
      let d, source = c.provider, note = '', error = '';
      try {
        const blocked = this.blockedReason();
        if (blocked) {
          if (!c.fallbackToRules) {
            if (trigger !== 'timer') this.publish({ trigger, source, action: 'hold', size: 0, sl: 0, tp: 0, reason: '', note: 'Skipped: ' + blocked, ms: 0 });
            return;
          }
          source = 'rules (fallback)'; note = 'AI skipped: ' + blocked; d = ruleBot(ctx);
        } else if (c.provider === 'rules') d = ruleBot(ctx);
        else { this.callsToday++; d = await askModel(c, ctx); }
      } catch (e) {
        error = e.message;
        if (e.rateLimited) this.backoffUntil = Date.now() + e.retryAfter * 1000;
        if (c.fallbackToRules) { source = 'rules (fallback)'; d = ruleBot(ctx); } else d = hold('');
        note = e.rateLimited ? `Rate limited, backing off ${e.retryAfter}s` : 'AI error';
      } finally { this.busy = false; }
      if (!d) return;
      const res = this.execute(d);
      this.publish({ trigger, source, ...d, executed: res.executed, note: [note, res.note].filter(Boolean).join(' | '), error, ms: Date.now() - t0 });
    }
    execute(d) {
      if (d.action === 'hold') return { executed: false, note: '' };
      if (Date.now() - this.lastTradeAt < this.cfg.tradeCooldownSec * 1000) return { executed: false, note: 'Skipped: trade cooldown' };
      const r = d.action === 'buy' ? this.broker.buy({ size: d.size, sl: d.sl, tp: d.tp, reason: d.reason }) : this.broker.close(d.reason || 'AI sell');
      if (r.ok) { this.lastTradeAt = Date.now(); return { executed: true, note: '' }; }
      return { executed: false, note: 'Rejected: ' + r.error };
    }
    publish(d) {
      const rec = { id: ++this.seq, t: Date.now(), ...d };
      this.decisions.push(rec); if (this.decisions.length > 200) this.decisions.shift();
      this.onDecision(rec);
    }
  }

  // ---- engine: the same messages the dashboard used to get over a WebSocket ----------------------------
  window.createEngine = function (emit) {
    const cfg = Object.assign({}, DEFAULTS, load(KEY, {}));
    if (!['limited', 'unlimited'].includes(cfg.limitMode)) cfg.limitMode = 'limited';
    if (!PROVIDERS.includes(cfg.provider)) cfg.provider = 'rules';
    cfg.candleSec = cfg.feed === 'mock' ? cfg.mockCandleSec : intervalSeconds(cfg.interval);
    const label = cfg.feed === 'mock' ? `${cfg.mockCandleSec}s` : cfg.interval;
    const saveCfg = () => store(KEY, Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, cfg[k]])));

    let candles = [], forming = null, ready = false;
    const broker = new Broker(cfg, (t) => emit({ type: 'trade', t }));
    const ai = new Controller(cfg, broker, () => {
      if (broker.price == null || candles.length < 5) return null;
      const all = forming ? candles.concat([forming]) : candles;
      const closes = candles.map((c) => c.c).concat([broker.price]);
      return { symbol: cfg.symbol, interval: label, price: broker.price, candles: all.slice(-30), forming: !!forming, ind: snapshot(closes), pos: broker.state().pos, equity: broker.equity(), cash: broker.cash };
    }, (d) => emit({ type: 'decision', d }));

    const initMsg = (full) => ({
      type: 'init',
      cfg: full ? { symbol: cfg.symbol, interval: label, candleSec: cfg.candleSec, feed: cfg.feed, providers: PROVIDERS } : null,
      candles: full ? (forming ? candles.concat([forming]) : candles) : null,
      state: broker.state(), ai: ai.status(), decisions: ai.decisions.slice(-60), curve: broker.curve,
    });

    const on = {
      history(h) { candles = h.slice(); ready = true; emit(initMsg(true)); },
      status(ok) { emit({ type: 'feed', ok }); },
      kline(c, closed) {
        broker.mark(c.c);
        if (closed) { candles.push(c); if (candles.length > 500) candles.shift(); forming = null; ai.onCandleClose(); } else forming = c;
        if (ready) emit({ type: 'kline', c, closed });
      },
    };
    const feed = cfg.feed === 'mock' ? mockFeed(cfg, on) : binanceFeed(cfg, on);

    setInterval(() => {
      if (!ready) return;
      const c = broker.curve[broker.curve.length - 1];
      emit({ type: 'state', state: broker.state(), ai: ai.status(), eq: c || null });
    }, 1000);

    return {
      settings: cfg,
      async start() { try { await feed.start(); } catch (e) { emit({ type: 'error', message: e.message }); } },
      handle(m) {
        if (m.type === 'set' && m.key === 'limitMode' && ['limited', 'unlimited'].includes(m.value)) { cfg.limitMode = m.value; saveCfg(); }
        else if (m.type === 'set' && m.key === 'provider' && PROVIDERS.includes(m.value)) { cfg.provider = m.value; ai.backoffUntil = 0; saveCfg(); }
        else if (m.type === 'toggleAI') ai.running = !ai.running;
        else if (m.type === 'runNow') ai.run('manual');
        else if (m.type === 'reset') { broker.reset(); ai.reset(); emit(initMsg(false)); }
        else if (m.type === 'saveSettings') { Object.assign(cfg, m.settings); saveCfg(); }
        emit({ type: 'ai', ai: ai.status() });
      },
    };
  };
})();
