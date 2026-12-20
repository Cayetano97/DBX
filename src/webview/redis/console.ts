// The Redis console: type commands the way redis-cli takes them and see the replies the way it prints them. Enter runs the line (Shift+Enter makes a new
// one, and several lines run one after the other), Up and Down walk the history. The host decides what may run (read only connections, dangerous commands,
// commands a console cannot do); this page types and shows.
import '../table/table.css';
import './redis.css';
import { followTheme } from '../theme.ts';
import type { ConsoleEntry, ConsoleInit, FromConsole, ToConsole } from '../../redis/protocol.ts';
import { el, tool } from '../dom.ts';
import { t } from '../i18n.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: FromConsole): void => vscode.postMessage(message);

class ConsolePage {
  private history: string[] = [];
  private at = 0;
  private draft = '';
  private busy = false;
  private readOnly = false;
  private readonly app = document.getElementById('app') as HTMLElement;
  private readonly bar = el('div', 'dbx-toolbar');
  private readonly title = el('div', 'dbx-title');
  private readonly log = el('div', 'dbx-rc-log');
  private readonly input = el('textarea', 'dbx-rc-input');
  private readonly run = tool('play', 'Run', 'Run the command (Enter)', 'run');
  private readonly cancel = tool('debug-stop', 'Stop', 'Stop running the lines that are left', 'cancel');
  private readonly clear = tool('clear-all', 'Clear', 'Clear the screen', 'clear');

  constructor() {
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', t('Console'));
    this.log.setAttribute('role', 'log');
    this.log.setAttribute('aria-live', 'polite');
    this.log.setAttribute('aria-label', t('Commands and replies'));
    this.input.rows = 2;
    this.input.spellcheck = false;
    this.input.placeholder = t('GET key · HGETALL key · SCAN 0 MATCH user:* COUNT 100   (Enter runs, Shift+Enter adds a line, Up and Down walk the history)');
    this.input.setAttribute('aria-label', t('Command'));
    this.cancel.hidden = true;
    this.run.addEventListener('click', () => this.submit());
    this.cancel.addEventListener('click', () => post({ type: 'cancel' }));
    this.clear.addEventListener('click', () => this.log.replaceChildren());
    this.input.addEventListener('keydown', (e) => this.key(e));
    this.bar.append(this.run, this.cancel, this.clear, this.title);
    const box = el('div', 'dbx-rc-box');
    box.append(this.input);
    this.app.append(this.bar, this.log, box);
    window.addEventListener('message', (event: MessageEvent<ToConsole>) => this.receive(event.data));
    post({ type: 'ready' });
  }

  private receive(m: ToConsole): void {
    if (m.type === 'init') this.start(m.init);
    else if (m.type === 'result') this.show(m.entry);
    else if (m.type === 'label') this.setLabel(m.label);
    else {
      this.busy = m.busy;
      this.run.disabled = m.busy;
      this.cancel.hidden = !m.busy;
      this.app.setAttribute('aria-busy', String(m.busy));
      if (!m.busy) this.input.focus();
    }
  }

  private start(init: ConsoleInit): void {
    this.readOnly = init.readOnly;
    this.history = init.history;
    this.at = this.history.length;
    if (init.placeholder) this.input.placeholder = init.placeholder;
    this.title.replaceChildren(el('b', '', init.connection), el('span', 'dbx-rc-label', `${init.label ?? `Redis ${init.version} · db${init.db}`}${init.readOnly ? t(' · read only') : ''}`));
    if (init.environment) this.title.append(el('span', 'dbx-badge', init.environment));
    if (init.readOnly) this.log.append(el('div', 'dbx-rc-note', t('This connection is read only: commands that change anything are refused.')));
    this.input.focus();
  }

  private setLabel(label: string): void {
    const node = this.title.querySelector('.dbx-rc-label');
    if (node) node.textContent = `${label}${this.readOnly ? t(' · read only') : ''}`;
  }

  private key(e: KeyboardEvent): void {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      this.submit();
    } else if (e.key === 'ArrowUp' && this.atEdge(-1) && this.at > 0) {
      e.preventDefault();
      if (this.at === this.history.length) this.draft = this.input.value;
      this.input.value = this.history[--this.at];
    } else if (e.key === 'ArrowDown' && this.atEdge(1) && this.at < this.history.length) {
      e.preventDefault();
      this.at++;
      this.input.value = this.at === this.history.length ? this.draft : this.history[this.at];
    }
  }

  /** The caret is on the first line (going up) or on the last (going down): only then do the arrows leave the text for the history. */
  private atEdge(direction: -1 | 1): boolean {
    const { value, selectionStart, selectionEnd } = this.input;
    if (selectionStart !== selectionEnd) return false;
    return direction === -1 ? !value.slice(0, selectionStart).includes('\n') : !value.slice(selectionEnd).includes('\n');
  }

  private submit(): void {
    const text = this.input.value;
    if (this.busy || text.trim() === '') return;
    if (this.history[this.history.length - 1] !== text) this.history.push(text);
    this.at = this.history.length;
    this.draft = '';
    this.input.value = '';
    post({ type: 'run', text });
  }

  private show(entry: ConsoleEntry): void {
    const block = el('div', `dbx-rc-entry${entry.ok ? '' : ' dbx-rc-failed'}`);
    const command = el('div', 'dbx-rc-command');
    command.append(el('span', 'dbx-rc-prompt', '›'), el('span', '', entry.command));
    const copy = tool('copy', '', 'Copy the reply', 'copy-reply');
    copy.addEventListener('click', () => post({ type: 'copy', text: entry.data === undefined ? entry.text : typeof entry.data === 'string' ? entry.data : JSON.stringify(entry.data, null, 2), what: 'The reply' }));
    command.append(el('span', 'dbx-rc-ms', entry.ms > 0 ? `${entry.ms} ms` : ''), copy);
    const reply = el('pre', 'dbx-rc-reply', entry.text);
    reply.setAttribute('tabindex', '0');
    block.append(command, reply);
    const stick = this.log.scrollTop + this.log.clientHeight >= this.log.scrollHeight - 24;
    this.log.append(block);
    if (stick) this.log.scrollTop = this.log.scrollHeight;
  }
}

new ConsolePage();
