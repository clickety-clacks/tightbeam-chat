/** The Gateway version feature that lets the signed-in person switch their own session's model. */
export const USER_MODEL_SWITCH_FEATURE = 'userModelSwitch';

/**
 * Whether the Gateway's negotiated features array advertises the user model switch.
 */
export function gatewaySupportsUserModelSwitch(version: unknown): boolean {
  if (!version || typeof version !== 'object' || Array.isArray(version)) return false;
  const features = (version as Record<string, unknown>).features;
  return Array.isArray(features) && features.includes(USER_MODEL_SWITCH_FEATURE);
}
