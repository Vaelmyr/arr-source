import path from 'node:path';

/**
 * Find the closest ancestor directory of `filePath` named `dirName`.
 *
 * @example findAncestorDir('/a/b/c/file.mkv', 'b') // '/a/b'
 * @returns The directory path, or `undefined` if no ancestor has that name.
 */
export function findAncestorDir(
    filePath: string,
    dirName: string,
): string | undefined {
    let dir = path.dirname(path.resolve(filePath));

    while (dir !== path.dirname(dir)) {
        if (path.basename(dir) === dirName) {
            return dir;
        }

        dir = path.dirname(dir);
    }

    return undefined;
}

/**
 * Check that `filePath` is strictly inside `parentDir` (the directory itself is excluded).
 */
export function isPathInside(parentDir: string, filePath: string): boolean {
    const relativePath = path.relative(
        path.resolve(parentDir),
        path.resolve(filePath),
    );

    return (
        relativePath !== '' &&
        relativePath !== '..' &&
        !relativePath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativePath)
    );
}
