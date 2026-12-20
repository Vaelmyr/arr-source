/**
 * Download priorities, with the values of the SABnzbd API (`priority` of `addfile`).
 * @see https://sabnzbd.org/wiki/configuration/5.1/api#addfile
 */
export enum DownloadPriority {
    /** The default priority of the category: `NORMAL`, as there are no category priorities. */
    DEFAULT = -100,
    PAUSED = -2,
    LOW = -1,
    NORMAL = 0,
    HIGH = 1,
    FORCE = 2,
}

/**
 * Get the priority a download runs with, resolving `DEFAULT` to `NORMAL`.
 */
export function getEffectivePriority(priority: number): number {
    return priority === DownloadPriority.DEFAULT
        ? DownloadPriority.NORMAL
        : priority;
}

/**
 * Compare two downloads by run order: higher priority first and, with the
 * same priority, the first one added.
 */
export function compareByRunOrder(
    a: { priority: number; order: number },
    b: { priority: number; order: number },
): number {
    return (
        getEffectivePriority(b.priority) - getEffectivePriority(a.priority) ||
        a.order - b.order
    );
}
