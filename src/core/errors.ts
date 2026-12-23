export type TgNotifierErrorCode =
  | 'CONFIG_INVALID'
  | 'CONFIG_NOT_FOUND'
  | 'PERSIST_CORRUPT'
  | 'SESSION_TASK_REQUIRED'
  | 'ASK_NOT_FOUND'
  | 'VALIDATION';

export class TgNotifierError extends Error {
  readonly code: TgNotifierErrorCode;

  constructor(code: TgNotifierErrorCode, message: string) {
    super(message);
    this.name = 'TgNotifierError';
    this.code = code;
  }
}