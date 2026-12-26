/**
 * Cloudflare Turnstile test secret keys (e.g. always-pass credentials).
 * The Worker and readiness share this so both reject test secrets identically.
 */
export function isTurnstileTestSecret(value: string): boolean {
  return /^[123]x0{20,}[A-Z]{2}$/.test(value.trim());
}
