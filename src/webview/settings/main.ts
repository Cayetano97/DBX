// The settings page: every DBX setting in one editor tab, grouped the way people think about them
// (connections, appearance, SQL, tables, export…) instead of by the order they were added. The host
// sends one snapshot; this page sends plain changes back. Search filters fields as you type, the
// scope switch chooses where a value is written (user or workspace), and a field whose value a
// connection overrides says so instead of letting the change look like it did nothing.
import '../table/table.css';
import './settings.css';
import { followTheme } from '../theme.ts';
import { el, icon } from '../dom.ts';
import { t } from '../i18n.ts';
import type { FieldState, FromWebview, SettingsSnapshot, SettingsTarget, ToWebview } from '../../settings/protocol.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: FromWebview): void => vscode.postMessage(message);

const COLORS: Record<string, string> = {
  red: '#e5484d', orange: '#f76b15', yellow: '#ffd60a', green: '#30a46c', blue: '#0090ff', purple: '#8e4ec6',
};

const sanitize = (key: string): string => key.replace(/[^a-z0-9]+/gi, '-');
const lower = (s: unknown): string => String(s ?? '').toLowerCase();

function btn(label: string, iconName: string, onClick: () => void, className = 'st-btn'): HTMLButtonElement {
  const b = el('button', className);
  b.type = 'button';
  if (iconName) b.append(icon(iconName));
  b.append(el('span', '', t(label)));
  b.addEventListener('click', onClick);
  return b;
}

class SettingsPage {
  private snapshot: SettingsSnapshot | undefined;
  private scope: SettingsTarget = 'global';
  private query = '';
  private active = 'connections';
  private readonly errors = new Map<string, string>();
  private lastFocus = '';
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The theme the host is currently previewing for this page, if any; repeats are not sent again. */
  private previewId: string | undefined;
  /** While the page is rebuilt: the destroyed cards' blur/leave events are not the person's doing. */
  private rendering = false;
  private scrolling = false;
  private scrollTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly app: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly scopeUser: HTMLButtonElement;
  private readonly scopeWorkspace: HTMLButtonElement;
  private readonly nav: HTMLElement;
  private readonly main: HTMLElement;

  constructor(app: HTMLElement) {
    this.app = app;

    const header = el('header', 'st-head');
    const titleRow = el('div', 'st-title-row');
    const title = el('h1', 'st-title');
    title.append(icon('gear'), el('span', '', t('DBX Settings')));
    const scopes = el('div', 'st-scopes');
    scopes.setAttribute('role', 'radiogroup');
    scopes.setAttribute('aria-label', t('Settings scope'));
    this.scopeUser = this.scopeButton(t('User'), 'global');
    this.scopeWorkspace = this.scopeButton(t('Workspace'), 'workspace');
    scopes.append(this.scopeUser, this.scopeWorkspace);
    titleRow.append(title, scopes);

    const searchRow = el('div', 'st-search-row');
    const searchBox = el('div', 'st-search');
    searchBox.append(icon('search'));
    this.search = el('input', 'st-search-input');
    this.search.type = 'search';
    this.search.placeholder = t('Search settings, connections, themes…');
    this.search.setAttribute('aria-label', t('Search settings'));
    this.search.addEventListener('input', () => {
      this.query = this.search.value;
      this.render(false);
    });
    searchBox.append(this.search);
    this.statusEl = el('div', 'st-status');
    this.statusEl.setAttribute('role', 'status');
    this.statusEl.setAttribute('aria-live', 'polite');
    searchRow.append(searchBox, this.statusEl);
    header.append(titleRow, searchRow);

    this.nav = el('nav', 'st-nav');
    this.nav.setAttribute('aria-label', t('Settings sections'));
    this.main = el('main', 'st-main');
    this.main.addEventListener('scroll', () => {
      // While the page scrolls, cards pass under a still pointer: do not preview each one crossed.
      this.scrolling = true;
      if (this.scrollTimer) clearTimeout(this.scrollTimer);
      this.scrollTimer = setTimeout(() => {
        this.scrolling = false;
      }, 150);
    });
    const layout = el('div', 'st-layout');
    layout.append(this.nav, this.main);
    const loading = el('p', 'st-loading', t('Loading settings…'));
    this.main.append(loading);
    this.app.append(header, layout);

    this.app.addEventListener('focusin', (e) => {
      const key = (e.target as HTMLElement | null)?.dataset?.focusKey;
      if (key) this.lastFocus = key;
    });
    window.addEventListener('message', (event: MessageEvent<ToWebview>) => this.onMessage(event.data));
    post({ type: 'ready' });
  }

  private scopeButton(label: string, target: SettingsTarget): HTMLButtonElement {
    const b = el('button', 'st-scope');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.textContent = label;
    b.dataset.scope = target;
    b.addEventListener('click', () => {
      if (this.scope === target) return;
      this.scope = target;
      this.render(false);
    });
    return b;
  }

  private onMessage(message: ToWebview): void {
    switch (message.type) {
      case 'init':
      case 'snapshot':
        this.snapshot = message.snapshot;
        this.errors.clear();
        this.render(true);
        return;
      case 'goto':
        this.active = message.section;
        this.render(false);
        this.scrollTo(message.section);
        return;
      case 'notice':
        this.showNotice(message.message);
        return;
      case 'error':
        if (message.key) this.errors.set(message.key, message.message);
        else this.showNotice(message.message);
        this.render(true);
        return;
    }
  }

  private showNotice(message: string): void {
    this.statusEl.textContent = t(message);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.statusEl.textContent = '';
    }, 4000);
  }

  private scrollTo(section: string): void {
    requestAnimationFrame(() => {
      document.getElementById(`section-${section}`)?.scrollIntoView({ block: 'start' });
    });
  }

  private matches(text: string): boolean {
    const q = this.query.trim().toLowerCase();
    return q === '' || text.toLowerCase().includes(q);
  }

  private fieldMatches(f: FieldState): boolean {
    if (this.query.trim() === '') return true;
    const section = this.snapshot?.sections.find((s) => s.id === f.section);
    const hay = [f.label, f.help, f.key, f.key.slice(4), f.keywords, section?.label, section?.keywords, ...(f.options ?? []).map((o) => o.label)].join(' ');
    return this.matches(hay);
  }

  private render(restoreFocus: boolean): void {
    const snap = this.snapshot;
    this.scopeUser.setAttribute('aria-checked', String(this.scope === 'global'));
    this.scopeUser.setAttribute('tabindex', this.scope === 'global' ? '0' : '-1');
    this.scopeWorkspace.setAttribute('aria-checked', String(this.scope === 'workspace'));
    this.scopeWorkspace.setAttribute('tabindex', this.scope === 'workspace' ? '0' : '-1');
    this.scopeWorkspace.disabled = !snap?.hasWorkspace;
    this.scopeWorkspace.title = snap?.hasWorkspace ? '' : t('Open a folder to use workspace settings');

    if (!snap) return;
    const scroll = this.main.scrollTop;
    this.rendering = true;
    this.renderNav();
    this.main.textContent = '';
    let shown = 0;
    for (const section of snap.sections) {
      const built = this.buildSection(section.id);
      if (built) {
        this.main.append(built);
        shown++;
      }
    }
    if (shown === 0) {
      const none = el('div', 'st-empty');
      none.append(icon('search'), el('p', '', t('No settings match “{0}”.', this.query.trim())));
      this.main.append(none);
    }
    this.main.scrollTop = scroll;
    if (restoreFocus && this.lastFocus) {
      const target = this.main.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(this.lastFocus)}"]`);
      target?.focus({ preventScroll: true });
    }
    this.rendering = false;
  }

  private renderNav(): void {
    const snap = this.snapshot;
    if (!snap) return;
    const navScroll = this.nav.scrollLeft;
    this.nav.textContent = '';
    for (const section of snap.sections) {
      const b = el('button', `st-nav-item${section.id === this.active ? ' st-on' : ''}`);
      b.type = 'button';
      b.setAttribute('aria-current', section.id === this.active ? 'true' : 'false');
      b.append(icon(section.icon), el('span', 'st-nav-label', t(section.label)));
      b.addEventListener('click', () => {
        this.active = section.id;
        if (this.query) {
          this.query = '';
          this.search.value = '';
        }
        this.render(false);
        this.scrollTo(section.id);
      });
      this.nav.append(b);
    }
    // The horizontal strip keeps its place across re-renders.
    this.nav.scrollLeft = navScroll;
  }

  private buildSection(id: string): HTMLElement | undefined {
    const snap = this.snapshot;
    if (!snap) return undefined;
    const section = snap.sections.find((s) => s.id === id);
    if (!section) return undefined;
    const searching = this.query.trim() !== '';
    const fields = snap.fields.filter((f) => f.section === id && f.control !== 'theme' && this.fieldMatches(f));

    let specialMatch = !searching;
    if (searching) {
      const q = this.query.trim().toLowerCase();
      const inSection = this.matches(`${section.label} ${section.keywords} ${section.blurb}`);
      if (id === 'connections') specialMatch = inSection || snap.connections.some((c) => this.matches([c.name, c.engine, c.endpoint, c.database, c.group, c.environment].join(' ')));
      else if (id === 'appearance') specialMatch = inSection || snap.themes.some((th) => lower(th.name).includes(q)) || snap.fields.filter((f) => f.section === id).some((f) => this.fieldMatches(f));
      else if (id === 'mcp') specialMatch = inSection || fields.length > 0 || snap.mcp.shared.some((c) => lower(c.name).includes(q));
      else if (id === 'support') specialMatch = inSection || [t('Show Log'), t('Copy diagnostics'), t('settings.json')].join(' ').toLowerCase().includes(q);
      else specialMatch = fields.length > 0;
    }
    if (!specialMatch && fields.length === 0) return undefined;

    const elSection = el('section', 'st-section');
    elSection.id = `section-${id}`;
    elSection.setAttribute('aria-labelledby', `section-${id}-title`);
    const head = el('div', 'st-section-head');
    const h = el('h2', 'st-section-title', '');
    h.id = `section-${id}-title`;
    h.append(icon(section.icon), el('span', '', t(section.label)));
    head.append(h, el('p', 'st-section-blurb', t(section.blurb)));
    elSection.append(head);

    if (id === 'connections') this.renderConnections(elSection);
    if (id === 'appearance') this.renderAppearance(elSection);
    if (id === 'tables' && snap.autoSaveMode !== 'off') {
      const warn = el('div', 'st-banner st-warn');
      warn.append(icon('warning'), el('span', '', t('VS Code auto save is on (“{0}”): table changes are written to the database as you edit them. DBX warns once per session.', snap.autoSaveMode)));
      elSection.append(warn);
    }
    if (id === 'mcp') this.renderMcp(elSection);

    for (const f of fields) elSection.append(this.fieldRow(f));

    if (id === 'sql') {
      const row = el('div', 'st-extra');
      row.append(btn('Clear query history', 'trash', () => post({ type: 'action', action: 'clearHistory' })));
      elSection.append(row);
    }
    if (id === 'export') {
      const note = el('div', 'st-note-row');
      note.append(el('span', 'st-note', snap.exportRemembered ? t('The export page remembers the choices you last exported with, over these settings.') : t('The export page starts from these settings until you export with other choices.')));
      if (snap.exportRemembered) note.append(btn('Forget remembered export choices', 'discard', () => post({ type: 'action', action: 'resetExportChoices' })));
      elSection.append(note);
    }
    if (id === 'queries') {
      const info = el('div', 'st-note-row st-stack');
      info.append(el('span', 'st-note', snap.savedFolderIsDefault ? t('Currently DBX’s own folder: {0}', snap.savedFolder) : t('Currently: {0}', snap.savedFolder)));
      const row = el('div', 'st-actions');
      row.append(
        btn('Choose folder…', 'folder-opened', () => post({ type: 'action', action: 'chooseSavedFolder' })),
        btn('Open folder', 'link-external', () => post({ type: 'action', action: 'openSavedFolder' })),
      );
      info.append(row);
      elSection.append(info);
    }
    if (id === 'support') this.renderSupport(elSection);
    return elSection;
  }

  private fieldRow(f: FieldState): HTMLElement {
    const row = el('div', 'st-field');
    row.dataset.key = f.key;
    const disabledScope = this.scope === 'workspace' && (f.appOnly === true || f.globalOnly === true);
    const scopeValue = this.scope === 'global' ? f.globalValue : f.workspaceValue;
    const controlId = `f-${sanitize(f.key)}`;
    const labelId = `lb-${sanitize(f.key)}`;

    const text = el('div', 'st-field-text');
    const label = el('label', 'st-label', t(f.label));
    label.id = labelId;
    label.htmlFor = controlId;
    text.append(label, el('p', 'st-help', t(f.help)));
    const meta = el('div', 'st-meta');
    meta.append(el('code', 'st-key', f.key));
    if (scopeValue !== undefined) {
      const mod = el('span', 'st-modified');
      mod.append(el('span', 'st-dot-mark'), el('span', '', t('Modified')));
      meta.append(mod);
    }
    if (f.overriddenBy.length > 0) {
      const chip = el('button', 'st-chip st-chip-link');
      chip.type = 'button';
      chip.title = f.overriddenBy.join(', ');
      chip.append(icon('database'), el('span', '', t('Overridden in {0} connection(s)', String(f.overriddenBy.length))));
      chip.addEventListener('click', () => {
        this.active = 'connections';
        this.query = '';
        this.search.value = '';
        this.render(false);
        this.scrollTo('connections');
      });
      meta.append(chip);
    }
    if (disabledScope) meta.append(el('span', 'st-note', t('User settings only')));
    else if (this.scope === 'workspace' && f.workspaceValue === undefined && f.globalValue !== undefined) meta.append(el('span', 'st-note', t('Uses the user value until changed here')));
    text.append(meta);

    const control = el('div', 'st-control');
    if (f.control === 'segments') {
      const group = el('div', 'st-segments');
      group.id = controlId;
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-labelledby', labelId);
      for (const o of f.options ?? []) {
        const b = el('button', `st-seg${String(f.value) === o.value ? ' st-on' : ''}`);
        b.type = 'button';
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(String(f.value) === o.value));
        b.dataset.focusKey = f.key;
        b.disabled = disabledScope;
        b.textContent = t(o.label);
        b.addEventListener('click', () => post({ type: 'set', key: f.key, value: o.value, target: this.scope }));
        group.append(b);
      }
      control.append(group);
    } else if (f.control === 'boolean') {
      const wrap = el('label', 'st-switch');
      const input = el('input', '');
      input.type = 'checkbox';
      input.id = controlId;
      input.checked = f.value === true;
      input.disabled = disabledScope;
      input.dataset.focusKey = f.key;
      const textSpan = el('span', 'st-switch-text', t(f.value === true ? 'On' : 'Off'));
      input.addEventListener('change', () => post({ type: 'set', key: f.key, value: input.checked, target: this.scope }));
      wrap.append(input, textSpan);
      control.append(wrap);
    } else if (f.control === 'select') {
      const select = el('select', 'st-select');
      select.id = controlId;
      select.disabled = disabledScope;
      select.dataset.focusKey = f.key;
      for (const o of f.options ?? []) {
        const opt = el('option', '', t(o.label));
        opt.value = o.value;
        select.append(opt);
      }
      select.value = String(f.value ?? '');
      select.addEventListener('change', () => post({ type: 'set', key: f.key, value: select.value, target: this.scope }));
      control.append(select);
    } else if (f.control === 'number') {
      const wrap = el('span', 'st-number');
      const input = el('input', 'st-input st-num');
      input.type = 'number';
      input.id = controlId;
      input.disabled = disabledScope;
      input.dataset.focusKey = f.key;
      input.value = f.value === undefined || f.value === null ? '' : String(f.value);
      if (f.min !== undefined) input.min = String(f.min);
      if (f.max !== undefined) input.max = String(f.max);
      input.step = String(f.step ?? (f.integer === true ? 1 : 'any'));
      input.inputMode = 'numeric';
      input.addEventListener('change', () => {
        const n = Number(input.value);
        if (input.value.trim() === '' || !Number.isFinite(n)) {
          this.errors.set(f.key, 'Enter a number');
          this.render(true);
          return;
        }
        post({ type: 'set', key: f.key, value: n, target: this.scope });
      });
      const box = el('span', 'st-numbox');
      const stepper = el('span', 'st-stepper');
      const stepButton = (iconName: string, label: string, atBound: boolean, up: boolean): HTMLButtonElement => {
        const b = el('button', 'st-step');
        b.type = 'button';
        b.tabIndex = -1;
        b.disabled = disabledScope || atBound;
        b.setAttribute('aria-label', t(label));
        b.title = t(label);
        b.append(icon(iconName));
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', () => {
          if (up) input.stepUp();
          else input.stepDown();
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
        return b;
      };
      const current = Number(f.value);
      stepper.append(
        stepButton('chevron-up', 'Increase', f.max !== undefined && Number.isFinite(current) && current >= f.max, true),
        stepButton('chevron-down', 'Decrease', f.min !== undefined && Number.isFinite(current) && current <= f.min, false),
      );
      const span = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? String(Math.trunc(Math.abs(n))).length : 0);
      const digits = Math.max(span(f.max), span(f.min), span(Number(f.value)), 1);
      box.style.width = `calc(${digits}ch + 42px)`;
      box.style.maxWidth = '100%';
      box.append(input, stepper);
      wrap.append(box);
      if (f.unit) wrap.append(el('span', 'st-unit', f.unit));
      control.append(wrap);
    } else {
      const input = el('input', 'st-input');
      input.type = 'text';
      input.id = controlId;
      input.disabled = disabledScope;
      input.dataset.focusKey = f.key;
      input.value = String(f.value ?? '');
      input.spellcheck = false;
      input.addEventListener('change', () => post({ type: 'set', key: f.key, value: input.value, target: this.scope }));
      control.append(input);
    }

    if (!disabledScope && scopeValue !== undefined) {
      const reset = btn('Restore default', 'discard', () => post({ type: 'reset', key: f.key, target: this.scope }), 'st-btn st-reset');
      reset.dataset.focusKey = f.key;
      reset.title = t('Restore the default for this scope');
      control.append(reset);
    }

    row.append(text, control);
    const err = this.errors.get(f.key);
    if (err) {
      const p = el('p', 'st-error', t(err));
      p.setAttribute('role', 'alert');
      row.append(p);
    }
    return row;
  }

  private renderConnections(host: HTMLElement): void {
    const snap = this.snapshot;
    if (!snap) return;
    const actions = el('div', 'st-actions st-actions-top');
    actions.append(
      btn('Add connection', 'plus', () => post({ type: 'action', action: 'addConnection' }), 'st-btn st-primary'),
      btn('Add from a connection string…', 'link', () => post({ type: 'action', action: 'addFromUrl' })),
      btn('Edit connections JSON', 'code', () => post({ type: 'action', action: 'editJson' })),
    );
    host.append(actions);
    if (snap.connections.length === 0) {
      host.append(el('p', 'st-empty-text', t('No connections yet. Add one, or paste a connection string from a hosting panel.')));
      return;
    }
    if (this.query.trim() !== '' && !snap.connections.some((c) => this.matches([c.name, c.engine, c.endpoint, c.database, c.group, c.environment].join(' '))) && !this.matches('connections connection server')) return;
    const grid = el('div', 'st-cards');
    for (const c of snap.connections) {
      if (this.query.trim() !== '' && !this.matches([c.name, c.engine, c.endpoint, c.database, c.group, c.environment].join(' ')) && !this.matches('connections')) continue;
      const card = el('article', 'st-card');
      const head = el('div', 'st-card-head');
      // The engine's logo, with the profile colour as a small badge on its corner when it has one.
      const engineWrap = el('span', 'st-engine-wrap');
      if (c.icon) {
        const img = el('img', 'st-engine-icon');
        img.src = c.icon;
        img.alt = '';
        img.title = c.engine;
        engineWrap.append(img);
      }
      if (c.color && COLORS[c.color]) {
        const dot = el('span', 'st-color-dot st-engine-dot');
        dot.style.background = COLORS[c.color];
        dot.setAttribute('aria-hidden', 'true');
        engineWrap.append(dot);
      }
      if (!c.icon && !c.color) engineWrap.append(el('span', 'st-color-dot'));
      head.append(engineWrap, el('h3', 'st-card-name', c.name));
      const status = el('span', `st-status-badge st-${c.status}`, t(c.status === 'connected' ? 'Connected' : c.status === 'connecting' ? 'Connecting…' : c.status === 'error' ? 'Error' : 'Disconnected'));
      head.append(status);
      const metaParts = [c.engine, c.endpoint, c.database && c.database !== c.endpoint ? c.database : undefined].filter(Boolean).join(' · ');
      const meta = el('p', 'st-card-meta', metaParts);
      card.append(head, meta);
      if (c.group) {
        const g = el('p', 'st-card-meta');
        g.append(icon('folder'), el('span', '', c.group));
        card.append(g);
      }
      const badges = el('div', 'st-badges');
      const badge = (text: string, iconName = ''): void => {
        const b = el('span', 'st-badge');
        if (iconName) b.append(icon(iconName));
        b.append(el('span', '', text));
        badges.append(b);
      };
      if (c.environment) badge(c.environment);
      if (c.readOnly) badge(t('Read only'), 'lock');
      if (c.confirmWrites) badge(t('Asks before changing'), 'shield');
      if (c.ssh) badge(t('SSH tunnel'));
      if (c.tls) badge('TLS');
      for (const o of c.overrides) badge(t('Sets its own {0}', o));
      if (badges.childNodes.length > 0) card.append(badges);

      const row = el('div', 'st-card-actions');
      row.append(btn('Edit', 'pencil', () => post({ type: 'action', action: 'editConnection', arg: c.id }), 'st-btn st-primary'));
      if (c.status === 'connected') row.append(btn('Disconnect', 'debug-disconnect', () => post({ type: 'action', action: 'disconnectConnection', arg: c.id })));
      else row.append(btn('Connect', 'play', () => post({ type: 'action', action: 'connectConnection', arg: c.id })));
      if (c.kind === 'sql') row.append(btn('Change database', 'database', () => post({ type: 'action', action: 'changeDatabase', arg: c.id })));
      row.append(btn('Rename', 'edit', () => post({ type: 'action', action: 'renameConnection', arg: c.id })));
      row.append(btn('Duplicate', 'copy', () => post({ type: 'action', action: 'duplicateConnection', arg: c.id })));
      row.append(btn('Group…', 'new-folder', () => post({ type: 'action', action: 'moveConnection', arg: c.id })));
      row.append(btn('Remove', 'trash', () => post({ type: 'action', action: 'removeConnection', arg: c.id }), 'st-btn st-danger'));
      card.append(row);
      grid.append(card);
    }
    if (grid.childNodes.length > 0) host.append(grid);
  }

  /** Asks the host to preview a theme (or restore the saved one); what is already shown is not asked again. */
  private previewTheme(id: string | undefined): void {
    if (this.previewId === id) return;
    this.previewId = id;
    post({ type: 'previewTheme', id });
  }

  private renderAppearance(host: HTMLElement): void {
    const snap = this.snapshot;
    if (!snap) return;
    if (snap.highContrast) {
      const warn = el('div', 'st-banner st-warn');
      warn.append(icon('warning'), el('span', '', t('A high-contrast editor theme is on, so it wins over every DBX theme. Your choice is kept for the other themes.')));
      host.append(warn);
    }
    const card = (id: string, name: string, custom: boolean): HTMLButtonElement => {
      const current = snap.currentTheme === id;
      const b = el('button', `st-theme-card${current ? ' st-on' : ''}`);
      b.type = 'button';
      b.dataset.theme = id;
      b.dataset.focusKey = `theme:${id}`;
      b.setAttribute('aria-pressed', String(current));
      const nameEl = el('span', 'st-theme-name', name);
      nameEl.title = name;
      b.append(nameEl);
      if (custom) b.append(el('span', 'st-badge', t('Yours')));
      if (current) {
        const check = icon('check');
        check.classList.add('st-theme-check');
        b.append(check);
      }
      // Rebuilding the page destroys and recreates this button under the pointer (and refocuses it):
      // those events must not look like the person leaving and re-entering the card, or the host
      // repaints the saved theme and then this one again and again.
      b.addEventListener('mouseenter', () => {
        if (!this.scrolling && !this.rendering) this.previewTheme(id);
      });
      b.addEventListener('mouseleave', () => {
        if (!this.rendering && this.previewId === id) this.previewTheme(undefined);
      });
      b.addEventListener('focus', () => {
        if (!this.rendering) this.previewTheme(id);
      });
      b.addEventListener('blur', (e) => {
        if (this.rendering) return;
        const next = e.relatedTarget instanceof HTMLElement ? e.relatedTarget.dataset.theme : undefined;
        if (next === undefined && this.previewId === id) this.previewTheme(undefined);
      });
      b.addEventListener('click', () => {
        // No preview-clearing first: the host drops the preview when it saves, so the page goes
        // straight from the previewed theme to the saved one instead of flashing the old theme.
        this.previewId = id;
        post({ type: 'set', key: 'dbx.theme', value: id, target: 'global' });
      });
      return b;
    };
    const gallery = el('div', 'st-themes');
    gallery.setAttribute('role', 'group');
    gallery.setAttribute('aria-label', t('Color themes'));
    gallery.append(card('default', t('Editor colors'), false));
    for (const th of snap.themes) {
      if (this.query.trim() !== '' && !this.matches(`${th.name} ${th.modes.join(' ')} theme`)) continue;
      gallery.append(card(th.id, th.name, th.custom));
    }
    host.append(gallery);

    const row = el('div', 'st-actions st-theme-actions');
    row.append(btn('Open custom themes folder', 'folder-opened', () => post({ type: 'action', action: 'openCustomThemes' })));
    const example = '{"defs":{"accent":"#4fc1ff"},"theme":{"background":"#1e1e1e","text":"#e6e6e6","primary":"accent"}}';
    const tipButton = el('button', 'st-tip-button');
    tipButton.type = 'button';
    tipButton.setAttribute('aria-label', t('How to write a custom theme'));
    tipButton.setAttribute('aria-describedby', 'st-theme-json-tip');
    tipButton.append(icon('info'));
    const tip = el('span', 'st-tip-bubble');
    tip.id = 'st-theme-json-tip';
    tip.setAttribute('role', 'tooltip');
    tip.append(
      el('strong', 'st-tip-title', t('Custom theme JSON')),
      el('span', 'st-tip-text', t('Save a .json file in this folder. It needs a "theme" object with at least "background", "text" and "primary" as hex colours (or names from an optional "defs" object); the other colours are filled in automatically.')),
      el('code', 'st-tip-code', example),
    );
    const wrap = el('span', 'st-tip-wrap');
    wrap.append(tipButton, tip);
    row.append(wrap);
    host.append(row);
  }

  private renderMcp(host: HTMLElement): void {
    const snap = this.snapshot;
    if (!snap) return;
    const m = snap.mcp;
    const banner = el('div', `st-banner${m.busy !== undefined || (m.enabled && m.shared.length === 0) ? ' st-warn' : ''}`);
    let text: string;
    if (!m.enabled) text = t('Off. Nothing is listening, and no token is handed out.');
    else if (m.busy !== undefined) text = t('On, but port {0} is already in use.', String(m.busy));
    else if (m.running !== undefined) text = t('Running on http://127.0.0.1:{0}, read-only, for {1} connection(s).', String(m.running), String(m.shared.length));
    else text = t('On, but not running.');
    banner.append(icon(m.enabled ? 'plug' : 'debug-disconnect'), el('span', '', text));
    host.append(banner);

    const shared = el('div', 'st-note-row');
    if (m.shared.length > 0) {
      shared.append(el('span', 'st-note', t('Shared with AI clients:')));
      for (const c of m.shared) {
        const chip = el('span', 'st-chip');
        chip.append(icon('database'), el('span', '', c.name));
        shared.append(chip);
      }
    } else {
      shared.append(el('span', 'st-note', t('No connections shared yet: a client could connect but would see nothing.')));
    }
    host.append(shared);

    const actions = el('div', 'st-actions');
    actions.append(
      btn('Choose connections to share…', 'database', () => post({ type: 'action', action: 'mcpChooseConnections' }), 'st-btn st-primary'),
      btn('Copy the command for Claude Code', 'copy', () => post({ type: 'action', action: 'mcpCopyClaude' })),
      btn('Copy the Claude Code command for all projects', 'copy', () => post({ type: 'action', action: 'mcpCopyClaudeUser' })),
      btn('Copy the Claude Code command for this project', 'copy', () => post({ type: 'action', action: 'mcpCopyClaudeProject' })),
      btn('Copy a .mcp.json entry', 'json', () => post({ type: 'action', action: 'mcpCopyConfig' })),
      btn('Write the .mcp.json entry in this project', 'json', () => post({ type: 'action', action: 'mcpWriteProjectConfig' })),
      btn('Copy token', 'key', () => post({ type: 'action', action: 'mcpCopyToken' })),
      btn('New token…', 'refresh', () => post({ type: 'action', action: 'mcpRegenerateToken' }), 'st-btn st-danger'),
    );
    host.append(actions);
    host.append(el('p', 'st-note', t('Everything a query returns is sent to the model: share only what you are happy to show it. The token itself is never shown on this page.')));
  }

  private renderSupport(host: HTMLElement): void {
    const snap = this.snapshot;
    if (!snap) return;
    const actions = el('div', 'st-actions');
    actions.append(
      btn('Show Log', 'output', () => post({ type: 'action', action: 'showLog' })),
      btn('Copy diagnostics', 'copy', () => post({ type: 'action', action: 'copyDiagnostics' })),
      btn('Open settings.json', 'code', () => post({ type: 'action', action: 'openSettingsJson' })),
    );
    host.append(actions, el('p', 'st-note', t('DBX {0}', snap.version)));
  }
}

new SettingsPage(document.getElementById('app')!);