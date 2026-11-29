/** Settings for the background observer, read from the `zaiAutocomplete.observe.*` keys. */
export interface ObserveSettings {
  /** Master switch: when false the observer makes no model calls and emits no offers. */
  enabled: boolean;
  /** Review a document shortly after it is saved. */
  onSave: boolean;
  /** A document with unreviewed edits is reviewed once it has been idle this long. */
  idleSeconds: number;
  /** How often the whole working tree is swept for bugs and improvements. */
  idleSweepMinutes: number;
  /** Offers below this confidence are dropped before the user ever sees them. */
  minConfidence: number;
  /** Offers at or above this confidence may also pop a notification when the chat is hidden. */
  popupConfidence: number;
  /** Most offers admitted in a trailing hour. */
  maxPerHour: number;
  /** Whether high-confidence offers may also raise a VS Code notification. */
  notify: boolean;
  /** Model used for reviews; '' means the fast model. */
  model: string;
}

export const DEFAULT_OBSERVE_SETTINGS: ObserveSettings = {
  enabled: true,
  onSave: true,
  idleSeconds: 45,
  idleSweepMinutes: 10,
  minConfidence: 0.6,
  popupConfidence: 0.8,
  maxPerHour: 6,
  notify: true,
  model: '',
};

/** Every configuration key the observer reads, without the `zaiAutocomplete.` prefix. */
export const OBSERVE_SETTING_KEYS = {
  enabled: 'observe.enabled',
  onSave: 'observe.onSave',
  idleSeconds: 'observe.idleSeconds',
  idleSweepMinutes: 'observe.idleSweepMinutes',
  minConfidence: 'observe.minConfidence',
  popupConfidence: 'observe.popupConfidence',
  maxPerHour: 'observe.maxPerHour',
  notify: 'observe.notify',
  model: 'observe.model',
} as const;

/**
 * Reads the observer settings through an injected getter so this module stays
 * free of VS Code. `get` already applies the `zaiAutocomplete.` prefix; the
 * VS Code wrapper lives in `vscode.ts`.
 */
export function readObserveSettings(
  get: <T>(key: string, fallback: T) => T,
  fastModel: string
): ObserveSettings {
  const model = get<string>('observe.model', DEFAULT_OBSERVE_SETTINGS.model).trim();
  return {
    enabled: get<boolean>('observe.enabled', DEFAULT_OBSERVE_SETTINGS.enabled),
    onSave: get<boolean>('observe.onSave', DEFAULT_OBSERVE_SETTINGS.onSave),
    idleSeconds: get<number>('observe.idleSeconds', DEFAULT_OBSERVE_SETTINGS.idleSeconds),
    idleSweepMinutes: get<number>(
      'observe.idleSweepMinutes',
      DEFAULT_OBSERVE_SETTINGS.idleSweepMinutes
    ),
    minConfidence: get<number>('observe.minConfidence', DEFAULT_OBSERVE_SETTINGS.minConfidence),
    popupConfidence: get<number>(
      'observe.popupConfidence',
      DEFAULT_OBSERVE_SETTINGS.popupConfidence
    ),
    maxPerHour: get<number>('observe.maxPerHour', DEFAULT_OBSERVE_SETTINGS.maxPerHour),
    notify: get<boolean>('observe.notify', DEFAULT_OBSERVE_SETTINGS.notify),
    model: model === '' ? fastModel : model,
  };
}
