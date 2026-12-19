import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Compare the provided API key with the expected one in constant time.
 * Both values are hashed first so the comparison does not leak the key length.
 *
 * @returns `false` if the provided key is not a string (e.g. a repeated query parameter)
 * or if no expected key is configured.
 */
export function isValidApiKey(
    provided: unknown,
    expected: string | undefined,
): boolean {
    if (typeof provided !== 'string' || !expected) {
        return false;
    }

    const digest = (value: string) =>
        createHash('sha256').update(value).digest();

    return timingSafeEqual(digest(provided), digest(expected));
}
