/**
 * The codes of structured tool errors. Each comes with a plain-language
 * message for the assistant and, where useful, details such as CEA's business
 * code or the failed validation rules.
 */
export type ErrorCode =
  | 'ceaUnavailable'
  | 'ceaRejected'
  | 'signInRequired'
  | 'signInDenied'
  | 'signInFailed'
  | 'signInTimedOut'
  | 'inactiveAccount'
  | 'accountNotUsable'
  | 'validationFailed'
  | 'applicationNotFound'
  | 'projectNotLinked'
  | 'projectLinkedElsewhere'
  | 'preconditionsNotMet'
  | 'rotationConfirmationRequired'
  | 'secretOutcomeUnknown'
  | 'secretNotSaved'
  | 'environmentFileTracked'
  | 'environmentFileUnsafe'
  | 'conformanceConfigurationMissing';

export class CeaMcpError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'CeaMcpError';
  }
}
