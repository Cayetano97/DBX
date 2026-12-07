// Messages between the ER diagram page (a webview in an editor tab) and the extension host.
import type { ErModel } from './model.ts';

export interface ErInit {
  /** What the tab says and what the page shows above the picture. */
  title: string;
  connection: string;
  environment?: string;
  model: ErModel;
  /** The table to start with selected, if the diagram was opened for one. */
  focus?: string;
  /** How many tables the schema has: the picture may show fewer. */
  total: number;
}

export type ToEr = { type: 'model'; init: ErInit } | { type: 'busy'; busy: boolean };

export type FromEr =
  | { type: 'ready' }
  | { type: 'open'; schema: string; name: string }
  | { type: 'copy'; text: string; what: string }
  | { type: 'saveSvg'; svg: string }
  /** Read the catalog again. */
  | { type: 'refresh' }
  /** Show more than the neighbourhood: the whole schema. */
  | { type: 'all' }
  | { type: 'log'; message: string };
