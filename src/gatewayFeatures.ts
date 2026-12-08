/** The Gateway version feature that lets the signed-in person switch their own session's model. */
export const USER_MODEL_SWITCH_FEATURE = 'userModelSwitch';

/**
 * Whether a Gateway `/version` body advertises the user model switch: a `features` array naming it,
 * a `features` object with it set to `true`, or a top-level `true`. Anything else is unsupported.
 */
export function gatewaySupportsUserModelSwitch(version: unknown): boolean {
  if (!version || typeof version !== 'object' || Array.isArray(version)) return false;
  const body = version as Record<string, unknown>;
  const features = body.features;
  if (Array.isArray(features) && features.includes(USER_MODEL_SWITCH_FEATURE)) return true;
  if (features && typeof features === 'object' && !Array.isArray(features) &&
      (features as Record<string, unknown>)[USER_MODEL_SWITCH_FEATURE] === true) return true;
  return body[USER_MODEL_SWITCH_FEATURE] === true;
}
