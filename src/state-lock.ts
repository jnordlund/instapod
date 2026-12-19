import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const sleep = new Int32Array(new SharedArrayBuffer(4));
const started = Math.trunc(performance.timeOrigin);

function isGone(pid: number, start: number): boolean {
    // A restarted container may immediately reuse the old server's PID.
    if (pid === process.pid) return start !== started;
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
}

function waitForOwner(lock: string): void {
    let entries: string[];
    try {
        entries = readdirSync(lock);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    if (!entries.length) return;
    const owner = entries[0];
    const match = /^(\d+)-(\d+)-[0-9a-f-]{36}\.tmp$/.exec(owner);
    if (entries.length !== 1 || !match) throw new Error(`Invalid state lock: ${lock}`);
    if (isGone(Number(match[1]), Number(match[2]))) {
        // Multiple waiters may notice a crash. Only remove the exact marker
        // we inspected, never a successor's lock or an entire directory.
        rmSync(join(lock, owner), { force: true });
    } else {
        Atomics.wait(sleep, 0, 0, 5);
    }
}

/**
 * Synchronous, local to one host/PID namespace. A POSIX directory rename can
 * replace an empty directory but never a non-empty one. Publish a non-empty
 * lock in one step so even a crash cannot leave an ownerless, held lock.
 * The unique owner marker doubles as the pending state file. Renaming it to
 * state.json commits the change and releases the lock in the same operation.
 */
export function withStateLock<T>(file: string, change: (tempFile: string) => T): T {
    const lock = `${file}.lock`;
    const owner = `${process.pid}-${started}-${randomUUID()}.tmp`;
    let dir = `${lock}.${owner}`;
    mkdirSync(dir);
    try {
        writeFileSync(join(dir, owner), "", { flag: "wx" });
        const deadline = performance.now() + 1_000;
        for (;;) {
            try {
                renameSync(dir, lock);
                dir = lock;
                break;
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
                if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${lock}`);
                waitForOwner(lock);
            }
        }
        return change(join(dir, owner));
    } finally {
        rmSync(join(dir, owner), { force: true });
        try {
            rmdirSync(dir);
        } catch (error) {
            // A successor may already own the lock or have released it.
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
        }
    }
}
