# Localization

DBX speaks English by default and is translated into German, Italian, French,
Spanish, Russian, Simplified Chinese, Japanese and Korean. By default (`auto`) it
follows VS Code's display language. The `dbx.language` setting in DBX Settings →
Appearance (or `settings.json`) can choose English or any of the eight translated
languages instead; DBX pages, dialogs, messages and workers use that choice at once,
and anything a language does not translate stays in English. Command palette titles,
view titles and the text VS Code's own Settings editor shows come from `package.nls.*`
and still follow VS Code's display language: VS Code resolves those files when it loads
the extension, and an extension cannot override them at runtime.

## What VS Code does

VS Code resolves the language itself, and both halves of an extension follow it:

- **The manifest** (`package.json`) uses `%key%` placeholders. VS Code reads
  `package.nls.<locale>.json` for the display language and `package.nls.json`
  (English) when there is no file for it. This is what translates the command
  palette, the view titles, the welcome views and the settings descriptions.
- **The code** uses `tr('English message')` from `src/shared/translate.ts`. At activation
  the extension binds `tr` to `vscode.l10n.t` when `dbx.language` is `auto`, or to the
  chosen `l10n/bundle.l10n.<locale>.json` bundle when a language is selected. VS Code
  loads `l10n/bundle.l10n.<locale>.json` (the `l10n` field of `package.json` says where)
  for the automatic mode, and returns the English message for any key that is not translated.
- **The pages** (webviews) get the same bundle written into the page as
  `window.__dbxL10n`, and `src/webview/i18n.ts` reads it with `t()`.

English is therefore the fallback at every level: no language pack, an
unsupported language, or one missing message all end in the English text.

## Files

| What | Where |
| --- | --- |
| Manifest keys (English) | `package.nls.json` |
| Manifest translations | `package.nls.<locale>.json` |
| Runtime keys (English) | `l10n/bundle.l10n.json` |
| Runtime translations | `l10n/bundle.l10n.<locale>.json` |
| Page helper | `src/webview/i18n.ts` |
| Message box helpers | `src/ui/messages.ts` |
| Tests | `test/i18n.test.ts` |

The locales are VS Code's names: `de`, `it`, `fr`, `es`, `ru`, `zh-cn`, `ja`, `ko`.
Portuguese and the rest of VS Code's languages fall back to English until
their files exist; adding one is only adding two files (see below).

## Writing a string

Extension code:

```ts
import { tr } from '../shared/translate.ts';
const title = tr('Save the diagram as an SVG image');
// With values, {0} is filled by the first argument:
const text = tr('Could not connect to {0}: {1}', name, reason);
```

`vscode.l10n.t` is used only inside `src/core/language.ts` to build the `auto`
translator. Every other host module goes through `tr`, so it follows `dbx.language`
when a language is chosen; a test keeps it that way.

Message boxes go through `src/ui/messages.ts` (`showError`, `showWarning`,
`showInfo`), which already calls `tr` on the message and on its buttons and detail:

```ts
showError('There are no connections yet.');
```

Webview code:

```ts
import { t } from '../i18n.ts';
const label = t('Add row');
const text = t('Copied {0} rows', count);
```

The shared toolbar (`tool`), the context menus and the table viewer's status
line translate what they are given, so a literal in the catalog is enough there.

## Adding a message

1. Write the English text in the code (it is the key) through `tr()` (extension
   host) or `t()` (webviews) and add it to `l10n/bundle.l10n.json` as
   `"English text": "English text"`.
2. Add the translation to each `l10n/bundle.l10n.<locale>.json`, under the same
   key, keeping `{0}` placeholders.
3. `npm test` checks that every language has every key and the same
   placeholders.

Manifest strings are the same: put `%key%` in `package.json`, the English in
`package.nls.json` and the translations in `package.nls.<locale>.json`.

## Adding a language

1. Copy `package.nls.json` to `package.nls.<locale>.json` and translate it.
2. Copy `l10n/bundle.l10n.json` to `l10n/bundle.l10n.<locale>.json` and
   translate it.
3. Add the locale code to `LANGUAGES` in `src/shared/language.ts`, to
   `LANGUAGE_LABELS` in `src/settings/catalog.ts`, to the `dbx.language` enum and
   enumDescriptions in `package.json`, and its label to every `package.nls*.json`.
4. Add the locale to `LOCALES` in `test/i18n.test.ts`.
5. `npm test` reports anything missing.

## Testing another language

Choose **DBX Settings → Appearance → Language** (`dbx.language`, also in `settings.json`)
and pick a language: DBX pages, dialogs, messages and workers switch to it at once,
without changing VS Code. `auto` keeps following VS Code's display language; the
manifest strings from `package.nls.*` (command palette, view titles, VS Code's own
Settings editor) always follow VS Code, so to test those use a language pack and
**Configure Display Language** or `code --locale=de`.

The data worker is a thread of its own and cannot call `vscode.l10n.t`: the extension hands it the active
language bundle when it starts the thread (and on every `dbx.language` change), and `src/shared/translate.ts`
(`tr`) reads it there (`bundleTranslator`). The worker passes the same bundle on to the threads it starts (the
SQLite worker and the export worker threads), and a language change is forwarded to the ones already open, so
their messages are translated too; `test/i18n.test.ts` and `test/workerClient.test.ts` check that `WorkerClient`
hands the bundle over and updates a running worker.


## Known gaps

The manifest strings, the runtime bundle keys and the pages' literal text are covered by
`test/i18n.test.ts`: every literal the code hands to `t()`, `tr()`, the message
boxes, the toolbar helpers or the pick/input labels must exist in the English bundle, every
English key must be used by the source, and a page may not set visible text without `t()`.
The same suite also scans the worker's own errors and notes, the texts handed to list
builders (plans, notes, problems, risks, errors), messages thrown with `new Error` and the
positional arguments of confirmations and message boxes, so a raw template in those places
fails the test.

What is still outside that net: text that is not UI at all (MCP tool descriptions and
instructions sent to the AI client, log lines, HTTP/JSON-RPC error messages, SQL keywords
and engine or encoding names) and manifest strings resolved by VS Code from `package.nls.*`
(command palette titles, view titles and VS Code's own Settings editor), which follow VS
Code's display language rather than `dbx.language`. Anything composed with values can
still be translated: write it as `tr('... {0} ...', value)` and add the key to the bundles.
