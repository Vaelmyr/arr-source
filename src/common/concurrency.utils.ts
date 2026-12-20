/**
 * Runs a task while respecting the limiter's concurrency.
 */
export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

/**
 * Create a limiter that runs at most `concurrency` tasks at a time:
 * the others wait, in the order they were submitted.
 *
 * @example
 * const limit = createLimiter(4);
 * const pages = await Promise.all(urls.map((url) => limit(() => fetch(url))));
 */
export function createLimiter(concurrency: number): Limiter {
    let active = 0;
    const waiting: Array<() => void> = [];

    return async <T>(task: () => Promise<T>): Promise<T> => {
        while (active >= concurrency) {
            await new Promise<void>((resolve) => waiting.push(resolve));
        }

        active++;

        try {
            return await task();
        } finally {
            active--;
            waiting.shift()?.();
        }
    };
}
