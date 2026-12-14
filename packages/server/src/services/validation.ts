import type { OneSubErrorCode, ValidateReceiptRequest } from '@onesub/shared';

export class ValidationFailure extends Error {
  constructor(readonly code: OneSubErrorCode, message: string) {
    super(message);
  }
}

// Apple normalizes UUID casing. Google account identifiers are opaque.
export function bindingMismatch(
  { platform, userId }: ValidateReceiptRequest,
  bound: string | null | undefined,
): boolean {
  if (!bound) return false;
  return platform === 'apple' ? bound.toLowerCase() !== userId.toLowerCase() : bound !== userId;
}
