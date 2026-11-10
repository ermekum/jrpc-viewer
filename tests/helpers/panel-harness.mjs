import { createPanel } from '../../panel.js';

export function event() {
  const listeners = new Set();
  return { addListener(fn) { listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); },
    emit(...args) { for (const fn of [...listeners]) fn(...args); }, listeners };
}

export function clock() {
  let nextId = 1;
  let now = Date.parse('2026-07-08T12:00:00.000Z');
  const timers = new Map();
  const frames = new Map();
  const intervals = new Map();
  return {
    now: () => now,
    setTimeout(fn, delay) { const id = nextId++; timers.set(id, { fn, time: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) { const id = nextId++; frames.set(id, fn); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setInterval(fn) { const id = nextId++; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
    tickIntervals() { for (const fn of [...intervals.values()]) fn(); },
    flushFrames() { const pending = [...frames.values()]; frames.clear(); for (const fn of pending) fn(); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.time <= now) { timers.delete(id); timer.fn(); }
    },
    timers, frames, intervals,
  };
}

class Element {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.className = '';
    this.scrollTop = this.scrollHeight = 0;
    this.listeners = new Map();
    const toggle = (name, force) => {
      const names = new Set(this.className.split(' ').filter(Boolean));
      const add = force ?? !names.has(name);
      if (add) names.add(name); else names.delete(name);
      this.className = [...names].join(' ');
    };
    this.classList = { toggle, add: name => toggle(name, true), remove: name => toggle(name, false) };
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node.tagName === 'fragment') { this.append(...[...node.children]); continue; }
      node.remove(); node.parent = this; this.children.push(node);
    }
  }
  prepend(node) { node.remove(); node.parent = this; this.children.unshift(node); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); this.parent = null; }
  replaceChildren(...nodes) { for (const child of this.children) child.parent = null; this.children = []; this.append(...nodes); }
  set textContent(value) { this.replaceChildren(); this.text = String(value); }
  get textContent() { return (this.text || '') + this.children.map(child => child.textContent).join(''); }
  addEventListener(name, fn) { const callbacks = this.listeners.get(name) || new Set(); callbacks.add(fn); this.listeners.set(name, callbacks); }
  removeEventListener(name, fn) { this.listeners.get(name)?.delete(fn); }
  emit(name, extra = {}) { for (const fn of this.listeners.get(name) || []) fn({ target: this, ...extra }); }
  querySelector(selector) {
    for (const child of this.children) {
      if (selector.startsWith('.') && child.className.split(' ').includes(selector.slice(1))) return child;
      const result = child.querySelector(selector); if (result) return result;
    }
    return null;
  }
}

export function panelHarness(t, { harEntries = [], download = () => {}, configure = () => {} } = {}) {
  const nodes = new Map();
  const document = {
    querySelector(selector) { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector); },
    querySelectorAll: () => [], createElement: tag => new Element(tag), createDocumentFragment: () => new Element('fragment'),
  };
  const timers = clock();
  const port = { onMessage: event(), onDisconnect: event(), postMessage(message) { messages.push(message); }, disconnect() {} };
  const messages = [];
  const chrome = { runtime: { id: "test-extension", connect: () => port }, devtools: { inspectedWindow: { tabId: 7 },
    network: { onRequestFinished: event(), getHAR(callback) { callback({ entries: harEntries }); } } } };
  document.querySelector('#redact-export').checked = true;
  configure({ chrome, port, timers });
  const panel = createPanel({ document, chrome, ...timers, download });
  t.after(() => panel.dispose());
  return { ...panel, ...timers, document, chrome, port, messages,
    requests: panel.state.requests,
    track(...requests) { port.onMessage.emit({ type: 'snapshot', requests }); timers.flushFrames(); },
    message(message) { port.onMessage.emit(message); timers.flushFrames(); },
    finish(entry) { chrome.devtools.network.onRequestFinished.emit(entry); timers.flushFrames(); },
    node: selector => document.querySelector(selector),
  };
}
